import { beforeEach, describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { BatchWriteCommand, DynamoDBDocumentClient, GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import {
  DynamoDirectory,
  DynamoDirectoryWriter,
  snapshotFromCsv,
  toDirectoryItem,
  type DirectoryItem,
} from "../src/index.js";
import { fixtureFiles } from "./fixtures.js";

const ddb = mockClient(DynamoDBDocumentClient);
const db = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1" }));
const tables = { directoryTable: "Directory", catalogTable: "ServiceCatalog" };
const { snapshot } = snapshotFromCsv(fixtureFiles());

beforeEach(() => ddb.reset());

describe("DynamoDirectory", () => {
  it("identifica por el índice byPhone aplicando precedencia", async () => {
    ddb.on(QueryCommand, { IndexName: "byPhone" }).resolves({
      Items: [
        toDirectoryItem("conductores", snapshot.drivers[0]!, "b1"),
        { ...toDirectoryItem("personal", snapshot.staff[0]!, "b1"), phone: snapshot.drivers[0]!.phone },
      ],
    });
    const c = await new DynamoDirectory(db, tables).identifyContact(snapshot.drivers[0]!.phone);
    expect(c).toMatchObject({ role: "COORDINATOR", refId: "STF-01" });
  });

  it("devuelve UNKNOWN si no hay coincidencias", async () => {
    ddb.on(QueryCommand).resolves({ Items: [] });
    expect((await new DynamoDirectory(db, tables).identifyContact("1")).role).toBe("UNKNOWN");
  });

  it("resuelve vehículo + cliente", async () => {
    ddb
      .on(GetCommand, { Key: { pk: "VEHICLE#TCA101", sk: "META" } })
      .resolves({ Item: toDirectoryItem("vehiculos", snapshot.vehicles[0]!, "b") });
    ddb
      .on(GetCommand, { Key: { pk: "CLIENT#CLI-001", sk: "META" } })
      .resolves({ Item: toDirectoryItem("clientes", snapshot.clients[0]!, "b") });
    const r = await new DynamoDirectory(db, tables).getVehicle("TCA101");
    expect(r?.client.clientId).toBe("CLI-001");
    ddb.on(GetCommand, { Key: { pk: "VEHICLE#NOPE", sk: "META" } }).resolves({});
    expect(await new DynamoDirectory(db, tables).getVehicle("NOPE")).toBeNull();
  });

  it("pagina el índice byType y filtra inactivos", async () => {
    const [a1, a2, a3, a4] = snapshot.allies.map((a) => toDirectoryItem("aliados", a, "b")) as [
      DirectoryItem,
      DirectoryItem,
      DirectoryItem,
      DirectoryItem,
    ];
    ddb
      .on(QueryCommand, { IndexName: "byType" })
      .resolvesOnce({ Items: [a1, a2], LastEvaluatedKey: { pk: "x" } })
      .resolvesOnce({ Items: [a3, a4] });
    const allies = await new DynamoDirectory(db, tables).listActiveAllies();
    expect(allies.map((a) => a.allyId)).toEqual(["AL-001", "AL-002", "AL-003"]);
  });
});

describe("DynamoDirectoryWriter", () => {
  it("escribe en lotes de 25 y poda lo que no vino en la importación", async () => {
    ddb.on(BatchWriteCommand).resolves({});
    ddb.on(QueryCommand).resolves({
      Items: [
        { pk: "ALLY#AL-001", sk: "META", importBatch: "nuevo" },
        { pk: "ALLY#AL-OLD", sk: "META", importBatch: "viejo" },
      ],
    });
    const allies = Array.from({ length: 30 }, (_, i) => ({ ...snapshot.allies[0]!, allyId: `A${i}` }));
    const summary = await new DynamoDirectoryWriter(db, tables).replaceEntity("aliados", allies, "nuevo", {
      prune: true,
    });
    expect(summary).toEqual({ written: 30, pruned: 1 });
    const writes = ddb.commandCalls(BatchWriteCommand);
    expect(writes).toHaveLength(3); // 25 + 5 puts, 1 delete
    expect(writes[2]!.args[0].input.RequestItems!.Directory![0]).toEqual({
      DeleteRequest: { Key: { pk: "ALLY#AL-OLD", sk: "META" } },
    });
  });

  it("no poda si la importación tuvo errores", async () => {
    ddb.on(BatchWriteCommand).resolves({});
    const summary = await new DynamoDirectoryWriter(db, tables).replaceEntity(
      "catalogo",
      snapshot.catalog,
      "b",
      { prune: false },
    );
    expect(summary.pruned).toBe(0);
    expect(summary.pruneSkippedReason).toBeDefined();
    expect(ddb.commandCalls(QueryCommand)).toHaveLength(0);
    const item = ddb.commandCalls(BatchWriteCommand)[0]!.args[0].input.RequestItems!.ServiceCatalog![0] as {
      PutRequest: { Item: Record<string, unknown> };
    };
    expect(item.PutRequest.Item).toMatchObject({
      pk: "SERVICE#PINCHAZO",
      sk: "WORKSHOP#*",
      entityType: "CATALOG",
    });
  });

  it("reintenta elementos no procesados", async () => {
    ddb
      .on(BatchWriteCommand)
      .resolvesOnce({ UnprocessedItems: { Directory: [{ PutRequest: { Item: { pk: "x" } } }] } })
      .resolves({});
    await new DynamoDirectoryWriter(db, tables).replaceEntity("clientes", snapshot.clients, "b", {
      prune: false,
    });
    expect(ddb.commandCalls(BatchWriteCommand)).toHaveLength(2);
  });

  it("el personal inactivo no queda indexado por teléfono", () => {
    const item = toDirectoryItem("personal", { ...snapshot.staff[0]!, active: false }, "b");
    expect(item.phone).toBeUndefined();
  });
});
