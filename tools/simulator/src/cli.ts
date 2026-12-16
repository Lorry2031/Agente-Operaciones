#!/usr/bin/env tsx
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { parseArgs } from "node:util";
import { normalizePhone } from "@lorry/domain";
import { DEFAULT_FIXTURES, loadDirectory } from "./directory-loader.js";
import { LocalPipeline, deliverRemote, type DeliveryReport } from "./local-pipeline.js";
import { newMessageId, type SimContent, type SimMessage } from "./meta-payload.js";
import { SCENARIOS, runScenario } from "./scenarios.js";

const HELP = `
Simulador de Lorry Operaciones (sin teléfonos reales)

Uso:
  pnpm sim directorio [--dir <carpeta>]            Importa los CSV y muestra resumen, errores y contactos
  pnpm sim enviar --de <tel> <contenido> [--url <endpoint>]
        contenido: --texto "..." | --ubicacion "lat,lng" | --foto | --audio | --boton <payload>
        --url envía a un endpoint desplegado (requiere SIM_META_APP_SECRET en el entorno)
  pnpm sim escenario <nombre>                       Ejecuta un escenario (${Object.keys(SCENARIOS).join(", ")})
  pnpm sim repl [--de <tel>]                        Conversación interactiva
`;

function printReport(report: DeliveryReport): void {
  console.log(`  ← webhook: HTTP ${report.response.statusCode} ${report.response.body}`);
  if (report.processed.length === 0) console.log("  (nada nuevo para el worker)");
  for (const { message, contact } of report.processed) {
    const who =
      contact.role === "UNKNOWN"
        ? "NO REGISTRADO"
        : `${contact.role} ${contact.name ?? ""} (${contact.refId})`;
    console.log(`  ✓ worker: ${message.content.type} de ${message.from} → ${who}`);
  }
}

function contentFromFlags(v: Record<string, string | boolean | undefined>): SimContent | null {
  if (typeof v.texto === "string") return { type: "text", text: v.texto };
  if (typeof v.ubicacion === "string") {
    const [lat, lng] = v.ubicacion.split(",").map(Number);
    if (lat === undefined || lng === undefined || Number.isNaN(lat) || Number.isNaN(lng)) return null;
    return { type: "location", lat, lng };
  }
  if (v.foto) return { type: "image", mediaId: `SIM_MEDIA_${Date.now()}`, caption: "foto simulada" };
  if (v.audio) return { type: "audio", mediaId: `SIM_AUDIO_${Date.now()}` };
  if (typeof v.boton === "string") return { type: "button", payload: v.boton };
  return null;
}

function simMessage(from: string, content: SimContent): SimMessage {
  return { from, id: newMessageId(), timestamp: Math.floor(Date.now() / 1000), content };
}

async function cmdDirectorio(dir: string): Promise<number> {
  const { directory, results } = loadDirectory(dir);
  let failed = false;
  for (const r of results) {
    console.log(`${r.kind.padEnd(14)} ${r.records.length}/${r.totalRows} válidos`);
    for (const e of r.errors) {
      failed = true;
      console.log(`   fila ${e.row}: ${e.message}`);
    }
  }
  console.log("\nContactos para simular:");
  for (const s of await directory.listStaff()) console.log(`  ${s.phone}  ${s.role.padEnd(11)} ${s.name}`);
  for (const w of await directory.listActiveWorkshops())
    console.log(`  ${w.driverPhone}  WORKSHOP    ${w.name} (${w.driverName})`);
  for (const a of await directory.listActiveAllies()) console.log(`  ${a.phone}  ALLY        ${a.name}`);
  return failed ? 1 : 0;
}

async function cmdEnviar(values: Record<string, string | boolean | undefined>): Promise<number> {
  const from = normalizePhone(String(values.de ?? ""));
  const content = contentFromFlags(values);
  if (!from || !content) {
    console.error("Falta --de <teléfono> o el contenido del mensaje.\n" + HELP);
    return 2;
  }
  const message = simMessage(from, content);
  if (typeof values.url === "string") {
    const secret = process.env.SIM_META_APP_SECRET;
    if (!secret) {
      console.error("Define SIM_META_APP_SECRET con el appSecret del entorno de staging.");
      return 2;
    }
    const r = await deliverRemote(values.url, secret, [message]);
    console.log(`HTTP ${r.status} ${r.body}`);
    return r.status === 200 ? 0 : 1;
  }
  const { directory } = loadDirectory(typeof values.dir === "string" ? values.dir : DEFAULT_FIXTURES);
  printReport(await new LocalPipeline(directory).deliver([message]));
  return 0;
}

async function cmdRepl(initialFrom: string | undefined, dir: string): Promise<number> {
  const { directory } = loadDirectory(dir);
  const pipeline = new LocalPipeline(directory);
  let from = normalizePhone(initialFrom ?? "") ?? "15550100001";
  let last: SimMessage | undefined;
  let exit = false;
  const rl = createInterface({ input: stdin, output: stdout });
  console.log(`Hablando como ${from}. Escribe texto o un comando:
  /como <tel>  /ubicacion <lat,lng>  /foto  /audio  /boton <payload>  /dup  /cola  /salir`);
  const prompt = () => stdout.write(`${from}> `);
  prompt();
  for await (const raw of rl) {
    const line = raw.trim();
    if (!line) {
      prompt();
      continue;
    }
    if (!stdin.isTTY) console.log(line);
    await handleLine(line);
    if (exit) break;
    prompt();
  }
  rl.close();
  return 0;

  async function handleLine(line: string): Promise<void> {
    const [cmd, ...rest] = line.split(" ");
    const arg = rest.join(" ");
    let content: SimContent | null = null;
    if (cmd === "/salir") {
      exit = true;
      return;
    } else if (cmd === "/como") {
      const p = normalizePhone(arg);
      if (p) {
        from = p;
        console.log(`  ahora eres ${from} (${(await directory.identifyContact(from)).role})`);
      } else console.log("  teléfono inválido");
      return;
    } else if (cmd === "/cola") {
      console.log(
        `  encolados: ${pipeline.queue.messages.length} · persistidos: ${pipeline.stored.length} · crudos en S3: ${pipeline.rawStore.objects.size}`,
      );
      return;
    } else if (cmd === "/dup") {
      if (!last) {
        console.log("  aún no hay mensaje para reenviar");
        return;
      }
      console.log("  reenviando el último webhook (como un reintento de Meta)");
      printReport(await pipeline.deliver([last]));
      return;
    } else if (cmd === "/ubicacion") content = contentFromFlags({ ubicacion: arg });
    else if (cmd === "/foto") content = contentFromFlags({ foto: true });
    else if (cmd === "/audio") content = contentFromFlags({ audio: true });
    else if (cmd === "/boton") content = contentFromFlags({ boton: arg });
    else if (cmd?.startsWith("/")) {
      console.log("  comando desconocido");
      return;
    } else content = { type: "text", text: line };
    if (!content) {
      console.log("  contenido inválido");
      return;
    }
    last = simMessage(from, content);
    printReport(await pipeline.deliver([last]));
  }
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      de: { type: "string" },
      texto: { type: "string" },
      ubicacion: { type: "string" },
      foto: { type: "boolean" },
      audio: { type: "boolean" },
      boton: { type: "string" },
      url: { type: "string" },
      dir: { type: "string" },
    },
  });
  const dir = values.dir ?? DEFAULT_FIXTURES;
  switch (command) {
    case "directorio":
      return cmdDirectorio(dir);
    case "enviar":
      return cmdEnviar(values);
    case "escenario": {
      const name = positionals[0];
      if (!name || !(name in SCENARIOS)) {
        console.error(`Escenario desconocido. Disponibles: ${Object.keys(SCENARIOS).join(", ")}`);
        return 2;
      }
      const result = await runScenario(name as keyof typeof SCENARIOS, loadDirectory(dir).directory);
      for (const line of result.log) console.log(line);
      console.log(result.passed ? "\nRESULTADO: OK" : "\nRESULTADO: FALLÓ");
      return result.passed ? 0 : 1;
    }
    case "repl":
      return cmdRepl(values.de, dir);
    default:
      console.log(HELP);
      return command ? 2 : 0;
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
