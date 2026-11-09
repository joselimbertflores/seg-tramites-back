# Migración a NestJS 12 y TypeScript 6

Se conserva CommonJS y la entrada `dist/main.js`. No cambian las URLs SSO, las variables de producción, los campos o índices MongoDB, los scripts de migración, los permisos ni los flujos de autenticación.

## Archivos y compatibilidad

| Archivos | Cambio |
| --- | --- |
| `tsconfig.json` | `module`/`moduleResolution: nodenext`, `isolatedModules`, `rootDir: .`, alias `src/*` relativo y tipos explícitos de Node, Express y Multer; se elimina `baseUrl`. Incluye los scripts para comprobación de tipos. |
| `tsconfig.build.json` | Compila solo `src`, con `rootDir: src` para conservar `dist/main.js`; el archivo incremental queda dentro de `dist`. |
| `tsconfig.spec.json`, `package.json` | Tipos Jest separados, transformación de archivos TypeScript con ts-jest y resolución del alias `src/*`; los paquetes JavaScript ESM se cargan mediante Jest 30 con VM Modules. `type: commonjs` mantiene CommonJS al usar NodeNext. |
| `package.json`, `package-lock.json` | Tipos Express 5 y Multer 2 alineados con el adaptador instalado. Requisito de Node 24.15+ en la rama 24 o 26+, suficiente para CLI y Jest. Se conservan las actualizaciones de dependencias ya presentes. |
| `src/app.module.ts` | Se conserva la adaptación de ConfigModule a `validationOptions.libraryOptions`, con los mismos valores Joi. |
| `src/main.ts`, `src/modules/auth/services/auth-http.service.ts`, `src/modules/auth/guards/session.guard.ts` | CSRF nativo global y eliminación de `assertRequestOrigin()`. Se reutiliza la lista existente de orígenes público/UI, sin exclusiones de rutas. Socket.IO conserva su validación independiente. |
| `src/modules/users/services/user.service.ts`, `src/modules/users/services/role.service.ts`, `src/modules/files/files.service.ts` | Se estrecha `unknown` comprobando objeto no nulo y propiedad `code`, sin `any`; se mantienen las respuestas a duplicados MongoDB (`11000`) y archivos inexistentes (`ENOENT`). |
| `src/modules/auth/auth.controller.ts`, `src/modules/auth/oauth.controller.ts`, `src/modules/files/files.controller.ts`, `src/modules/groupware/gateways/groupware.gateway.ts` | Importaciones explícitas de tipos para firmas decoradas bajo `isolatedModules`. |
| `src/modules/communications/schemas/archive.schema.ts`, `src/modules/communications/schemas/communication.schema.ts` | Únicamente se separa la importación del alias `ProcedureDocument` mediante `import type`. No cambian campos, validaciones, referencias ni índices. |
| `src/modules/auth/csrf.spec.ts` | Pruebas HTTP con los controladores y SessionGuard reales, y servicios de datos/SSO simulados. Archivos estáticos, multipart y handshakes Socket.IO usan sus módulos reales. |
| `src/runtime-compatibility.spec.ts` | Registro y validación de modelo Mongoose sin conexión, Mailer con transporte JSON sin red y registro del cron existente sin ejecutarlo. |
| `README.md`, `docs/authentication.md`, este documento | Requisitos de ejecución, comportamiento CSRF y comprobaciones de despliegue. |

NodeNext determina el formato a partir de `package.json`; no implica convertir la aplicación a ESM. La guía oficial permite mantener CommonJS al consumir NestJS 12. Jest necesita un Node más reciente que el mínimo del framework: esta migración se verifica con Node 24.21.0, TypeScript 6.0.3, Jest 30.5.2 y ts-jest 29.4.15. Véase la [guía oficial de migración](https://docs.nestjs.com/migration-guide).

## CSRF y Express 5

`enableCsrfProtection()` se registra inmediatamente después de crear la aplicación y obtener los orígenes configurados. Protege también login LOCAL, logout y rutas inexistentes antes del parser y los guards. No hay exclusiones. Se conserva el origen público para proxies que reescriben `Host`, y la UI opcional para Angular en otro origen; no se agregan dominios ni localhost implícitos.

El Back-Channel Logout entre servidores sin cabeceras de navegador llega a la validación del token firmado. Los GET OIDC siguen permitidos y mantienen su validación específica. Los detalles, diferencias con el control anterior y límites de los GET con efectos secundarios están en [autenticación](authentication.md) y la [documentación CSRF de NestJS](https://docs.nestjs.com/security/csrf).

La revisión de Express 5 no encontró rutas de aplicación con comodines anónimos, parámetros opcionales antiguos ni escrituras sobre `req.query`. El comodín predeterminado del ServeStatic instalado admite las rutas Angular; se comprueban raíz, enlace profundo, PDF y el MIME `text/javascript` de los assets JavaScript. Se comprueban también formulario URL-encoded de login/backchannel, subida multipart con FileInterceptor y validador real, y descarga mediante `sendFile`. Se conservan los validadores y límites de carga. Los MIME de archivos estáticos siguen los valores de Express 5. Referencia: [migración oficial de Express 5](https://expressjs.com/en/guide/migrating-5/).

## Verificación automatizada

Ejecutada con Node 24.21.0:

- `npm run build`: correcto; entrada CommonJS en `dist/main.js`, sin imports residuales `require("src/...")`.
- `npm test -- --runInBand`: 3 suites y 31 pruebas correctas.
- `npm ls`: correcto, sin dependencias inválidas; framework/adaptadores/testing 12.4.2, Mongoose 7.8.1, Mailer 3.0.2, Socket.IO mediante adaptador 12.4.2, ServeStatic 12.1.1 y Schedule 12.0.3.
- `tsc -p tsconfig.json --noEmit --incremental false`: correcto, incluidos los scripts, sin ejecutarlos.
- `tsc -p tsconfig.spec.json --noEmit --incremental false`: correcto.
- `git diff --check`: correcto.

Las pruebas cubren aceptación del origen propio, UI confiable, clientes sin cabeceras de navegador y fallback Host/Origin; rechazo de orígenes ajenos, `null`, `same-site` y `cross-site` no confiables; cookies HttpOnly/Secure/SameSite; sesión requerida en rutas privadas; rechazo antes del parser, procesamiento de credenciales y archivos; logout; backchannel válido/erróneo mediante verificador simulado; navegación OIDC; y allowRequest de Socket.IO.

Las pruebas HTTP/Socket.IO necesitan abrir puertos locales. En este entorno se ejecutaron con permiso ampliado tras un bloqueo `EPERM` del sandbox.

## Comprobaciones manuales pendientes

1. En staging con la configuración y proxy reales: login LOCAL, contraseña incorrecta, cookie de sesión, `/api/auth/me`, carga/descarga y logout. Verificar raíz Angular y recarga de enlaces profundos.
2. Completar un login SIAU real con Authorization Code + PKCE S256; comprobar callback actual, JWKS, creación de sesión y logout remoto. Las pruebas automatizadas de controladores simulan SIAU y no certifican su conectividad o sus claves.
3. Enviar un Logout Token firmado real desde SIAU por Back-Channel Logout y comprobar revocación idempotente, conservación de sesiones LOCAL y desconexión de sockets. Confirmar que el emisor no agrega cabeceras de origen de navegador; no se creó una excepción preventiva.
4. Validar conexiones reales MongoDB y SMTP, y observar la siguiente ejecución del cron en staging. La suite valida integración y registro sin escribir datos de aplicación ni enviar correo externo.
5. Si se usa Angular separado, comprobar el origen exacto de `SEG_TRAMITES_UI_URL` y CORS con credenciales. Comprobar también CSRF y Socket.IO a través del proxy de producción. No cambiar el dominio institucional durante esta migración.

Los GET existentes que pueden crear chats siguen requiriendo una revisión independiente: la protección nativa, como la anterior, permite GET, HEAD y OPTIONS. No se modifica su lógica en esta actualización.
