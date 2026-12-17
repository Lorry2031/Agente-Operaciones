# Puesta en marcha de staging

Guía de una sola vez para dejar staging funcionando. Orden: AWS → GitHub → primer despliegue en
`dry-run` → Meta (WhatsApp) → plantillas → pruebas con números del equipo.

Nadie comparte llaves ni contraseñas por chat ni en el repositorio. GitHub entra a AWS con un rol de
confianza (OIDC) y los tokens de Meta van directo a Secrets Manager.

Las pantallas de AWS, GitHub y Meta cambian de nombre con frecuencia. Si un menú no coincide, busca la
opción por su nombre en la ayuda de cada consola.

## 1. AWS (cuenta de staging, región us-east-1)

Lo hace alguien con permisos de administrador en la cuenta de staging, una sola vez. No hace falta
instalar nada: todo se puede hacer desde **AWS CloudShell** (el ícono de terminal en la consola).

1. Abrir CloudShell en **us-east-1** y preparar la cuenta para CDK:

   ```bash
   npx aws-cdk@2 bootstrap aws://$(aws sts get-caller-identity --query Account --output text)/us-east-1
   ```

2. En la consola de **CloudFormation** (us-east-1), crear un stack con el archivo
   `infra/bootstrap/github-deploy-role.yaml` del repositorio:
   - Nombre del stack: `LorryOps-GitHubDeploy`.
   - Parámetros: dejar los valores por defecto. Poner `CreateOidcProvider = false` solo si la cuenta ya
     tiene el proveedor `token.actions.githubusercontent.com`.
   - Aceptar que el stack crea un rol de IAM.
3. Copiar la salida `DeployRoleArn` del stack.
4. En la consola de **Amazon Bedrock** (us-east-1), habilitar el acceso a los modelos de Anthropic Claude.

**Qué permite ese rol:** solo asumir los roles que creó `cdk bootstrap`, y solo desde el environment
`staging` de este repositorio. No tiene llaves de acceso y no sirve desde otro repositorio ni desde
otra rama sin aprobación.

## 2. GitHub (repositorio Lorry2031/Agente-Operaciones)

En **Settings → Environments → New environment**, crear `staging`:

1. **Required reviewers:** las personas que aprueban cada despliegue.
2. **Deployment branches:** solo `main`.
3. **Variables** del environment:

   | Variable              | Valor                                                                      |
   | --------------------- | -------------------------------------------------------------------------- |
   | `AWS_DEPLOY_ROLE_ARN` | La salida `DeployRoleArn` del paso 1.3                                     |
   | `AWS_ACCOUNT_ID`      | Número de 12 dígitos de la cuenta de staging                               |
   | `ALARM_EMAIL`         | Correo que recibe las alarmas (mejor una lista del equipo que una persona) |

4. **Secrets** del environment (solo para el paso 6):

   | Secreto              | Valor                                                                                                           |
   | -------------------- | --------------------------------------------------------------------------------------------------------------- |
   | `OUTBOUND_ALLOWLIST` | Teléfonos del equipo que pueden recibir mensajes, sin `+`, separados por coma (ej. `573001112233,573004445566`) |

   Los teléfonos van como secreto porque son datos personales: así no quedan visibles en la configuración
   del repositorio.

## 3. Primer despliegue (sin enviar nada)

Requisito: el código de la fase 1 debe estar en `main`, vía pull request revisado.

1. **Actions → Desplegar staging → Run workflow**, con `outbound_mode = dry-run`.
2. Un revisor aprueba el despliegue.
3. El flujo corre las pruebas, muestra las diferencias y despliega los 4 stacks: Data, Workflow,
   Messaging y Observability.
4. El resumen de la ejecución muestra las salidas. Anotar estas:
   - `WebhookUrl` (stack Messaging);
   - `MetaSecretName` (`lorry/staging/meta-webhook`);
   - `WhatsAppSecretName` (`lorry/staging/whatsapp-api`);
   - `ImportsBucketName` (stack Data).
5. Confirmar la suscripción a las alarmas en el correo que llega de AWS (SNS).
6. Cargar el directorio de prueba: subir los CSV de `tools/simulator/fixtures/directorio/` a
   `s3://<ImportsBucketName>/imports/<entidad>/<fecha>.csv` (ver `docs/data/csv-format.md`).

En `dry-run` el sistema funciona completo, pero ningún mensaje sale: los envíos solo quedan en los logs.

## 4. Meta: app de WhatsApp Business y número de prueba

Lo hace quien administre la cuenta de Meta Business de Lorry.

1. En **developers.facebook.com → My Apps → Create app**, crear una app de tipo **Business**
   vinculada al portafolio de negocio de Lorry.
2. Agregar el producto **WhatsApp**. Meta asigna un **número de prueba** gratuito y muestra su
   **Phone number ID**.
3. En la sección del número de prueba, agregar como destinatarios los teléfonos del equipo que van a
   probar (Meta permite hasta 5 y cada uno confirma con un código). Son los mismos de `OUTBOUND_ALLOWLIST`.
4. **Token permanente:**
   - En **Business Settings → Users → System users**, crear un usuario de sistema (rol Admin) y
     asignarle la app.
   - Generar un token con los permisos `whatsapp_business_messaging` y `whatsapp_business_management`.
   - El token temporal de 24 h que muestra la app no sirve para staging.
5. **App secret:** en **App settings → Basic**, copiar el _App secret_.
6. **Cargar los secretos** en la consola de **Secrets Manager** (us-east-1). Se pegan directo en la
   consola, nunca por chat ni correo:
   - `lorry/staging/meta-webhook`: en `appSecret`, el App secret. El `verifyToken` ya viene generado:
     copiarlo para el paso siguiente.
   - `lorry/staging/whatsapp-api`: en `accessToken`, el token del usuario de sistema; en
     `phoneNumberId`, el Phone number ID.
7. **Webhook:** en **WhatsApp → Configuration**:
   - Callback URL = `WebhookUrl` del paso 3.4.
   - Verify token = el `verifyToken`.
   - **Verify and save**, y luego suscribir el campo **messages**.

Prueba de humo, que sigue en `dry-run`: desde un teléfono registrado, escribir al número de prueba.
Debe pasar lo siguiente:

- El mensaje aparece en la tabla Messages y se abre un caso en la tabla Cases.
- Los logs del worker muestran la respuesta del agente (no sale porque está en `dry-run`).
- Ninguna alarma se dispara.

## 5. Plantillas

En **WhatsApp Manager → Message templates**, crear las 12 plantillas de la fase 1 de
`docs/whatsapp-templates.md`: las secciones 1 a 9 (incluida la 4b), más `lorry_actualizacion_caso` y
`lorry_confirmar_cierre` de la tabla de contingencia (`lorry_continuar_whatsapp` es de la fase 3 y
puede esperar). Usar exactamente esos nombres, la categoría **Utility**, el idioma **Spanish** (código
`es`, el que usa el código) y los mismos botones.
La aprobación tarda desde minutos hasta un día. Sin plantillas aprobadas solo funcionan los mensajes
dentro de la ventana de 24 h.

## 6. Pruebas con números del equipo (requiere aprobación explícita)

1. Verificar que `OUTBOUND_ALLOWLIST` tiene solo teléfonos del equipo que aceptaron participar.
2. **Run workflow** con `outbound_mode = allowlist`, y aprobar.
3. Recorrer los escenarios de la sección 9 con teléfonos reales del equipo, cada uno en su rol. El
   directorio de prueba debe tener esos teléfonos como conductor, carro taller, aliado y coordinador:
   subir una versión del CSV con ellos, sin guardarla en el repositorio.
4. Cualquier número fuera de la lista queda bloqueado. En los logs aparece `envío no realizado` con
   el teléfono seudonimizado.

Para volver a silenciar todo: **Run workflow** con `outbound_mode = dry-run`.

## Problemas comunes

| Síntoma                                                   | Causa probable                                                                                                 |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| El flujo falla en «Configure AWS credentials»             | `AWS_DEPLOY_ROLE_ARN` mal copiado, o el despliegue no se lanzó desde `main` con el environment `staging`       |
| `cdk deploy` dice que falta bootstrap                     | Falta el paso 1.1 en us-east-1                                                                                 |
| Meta no verifica el webhook                               | El verify token no coincide con el `verifyToken` del secreto                                                   |
| Los mensajes llegan a la tabla pero el agente no responde | Falta el acceso a Claude en Bedrock (paso 1.4) o los permisos de Bedrock (runbook: pendientes de verificación) |
| El canal dice que el secreto debe tener valores reales    | `lorry/staging/whatsapp-api` todavía tiene los marcadores `REEMPLAZAR...`                                      |
