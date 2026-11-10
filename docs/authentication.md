# Autenticación LOCAL y SIAU

Seg-Trámites admite credenciales LOCAL y autenticación institucional mediante SIAU (Identity Hub). Ambos métodos crean una sesión propia en MongoDB y utilizan la misma autorización local. Las responsabilidades de `User`, `Officer`, `Account`, roles y permisos se describen en [Identidad y cuentas operativas](identity-and-accounts.md).

El contrato OIDC y Single Logout se mantiene en la [documentación oficial de integración de SIAU](https://github.com/joselimbertflores/identity-hub-back/blob/refactor/oidc-session-model/docs/architecture/client-integration.md), rama `refactor/oidc-session-model`. Aquí se documentan las decisiones específicas de Seg-Trámites.

## Login LOCAL

`POST /api/auth` valida `login` y `password` con bcrypt y exige `User.isActive=true`. Crea una sesión `LOCAL`, sin `identitySid`, reemplaza la sesión presentada por el navegador y limpia la cookie de transacción OAuth.

`PUT /api/auth` permite cambiar la contraseña desde una sesión LOCAL si el usuario conserva credenciales locales. Las contraseñas institucionales se administran en SIAU. Un usuario híbrido puede utilizar ambos métodos; tener `externalKey` no deshabilita sus credenciales LOCAL.

## Login SIAU

La integración utiliza Authorization Code con PKCE S256 y `scope=openid`:

1. `GET /auth/login` guarda en `oauth_transactions` una transacción de cinco minutos con el hash de `state`, `nonce` y el verificador PKCE. La vincula al navegador mediante una cookie opaca y redirige a SIAU.
2. `GET /auth/callback` consume atómicamente la transacción, comprueba `state` y su expiración, y canjea el código desde el backend mediante HTTP Basic y el verificador PKCE.
3. Valida el ID Token según el contrato de SIAU: RS256/JWKS, `kid`, emisor y audiencia exactos, tiempos, `nonce` e identidad, incluido `sid`.
4. Busca un `User` previamente aprovisionado por `externalKey`. Si no existe, rechaza con `not_provisioned`; el callback no crea usuarios. Crea una sesión `IDENTITY_HUB` con `identitySid=sid`, reemplaza la sesión anterior y redirige a `/home`. Los errores vuelven a `/login?error=…`.

Estas dos rutas están fuera del prefijo `/api`. El ID Token solo se utiliza durante el callback; no se persiste ni se entrega al frontend. El access token no sostiene la sesión local y no hay renovación mediante refresh token.

## Sesión y autorización

La cookie opaca `seg_tramites_session` identifica un registro de `auth_sessions` asociado al `_id` del `User` local. Las sesiones duran diez horas absolutas, sin prolongación por actividad. El vencimiento se comprueba al resolverlas; la limpieza TTL de MongoDB no determina su validez.

`SessionGuard` protege HTTP salvo las rutas `@Public()`. Comprueba sesión, vencimiento y existencia del usuario; para LOCAL exige además `isActive`. Desactivar un usuario mediante la administración elimina sus sesiones LOCAL. SIAU conserva la autoridad sobre sus sesiones institucionales mediante `sid` y Back-Channel Logout: `User.isActive` no las bloquea.

Las peticiones normales no consultan SIAU. `GET /api/auth/me` devuelve usuario, método de autenticación, cuenta, menú y permisos; `updatedPassword` aparece solo para LOCAL. La autorización se resuelve con los roles actuales del usuario y de su cuenta, sin almacenar permisos en la sesión.

## Cookies, CSRF y CORS

| Cookie | Alcance | Política |
| --- | --- | --- |
| `seg_tramites_session` | `Path=/` | `HttpOnly`; `SameSite` configurable, `lax` por defecto. |
| `seg_tramites_oauth_transaction` | `Path=/auth` | `HttpOnly`; `SameSite=Lax` para el retorno OIDC. |

Ambas usan `AUTH_COOKIE_SECURE`, obligatorio en producción. `AUTH_COOKIE_SAME_SITE=none` exige `Secure`.

`main.ts` activa el CSRF nativo de NestJS 12 con `app.enableCsrfProtection({ trustedOrigins })`, antes del parser y los guards, sin exclusiones de rutas. También cubre login LOCAL, logout y endpoints públicos. Es una comprobación de origen, sin token CSRF:

- `GET`, `HEAD` y `OPTIONS` pasan sin comprobación de origen.
- En los demás métodos, `Sec-Fetch-Site=same-origin` o `none` permite la petición; otros valores requieren un `Origin` confiable.
- Sin `Sec-Fetch-Site`, se permite la ausencia de `Origin` o su coincidencia con `Host`; un `Origin` confiable también se acepta. Los rechazos devuelven `403`.

`trustedOrigins` contiene únicamente los orígenes de `SEG_TRAMITES_PUBLIC_URL` y de la UI opcional. El origen público permite operar detrás de proxies que reescriben `Host`. No se agregan dominios de SIAU, localhost ni comodines implícitos. El Back-Channel Logout entre servidores, sin `Origin` ni Fetch Metadata, pasa este control y se autentica mediante el token firmado; las navegaciones GET de OIDC se protegen con `state`, `nonce` y PKCE.

CORS HTTP se habilita solo cuando existe `SEG_TRAMITES_UI_URL`, para ese único origen y con credenciales. CORS y las opciones de cookie no sustituyen la protección CSRF.

Límite actual: `GET /api/chat/start/:receiverId` y `GET /api/chat/account/:accountId` pueden crear chats y quedan fuera del control CSRF por su método HTTP.

## Logout y Back-Channel Logout

`POST /api/auth/logout` no requiere una sesión válida. Elimina la sesión presentada y limpia ambas cookies. Para LOCAL termina allí; para SIAU conserva previamente el `identitySid` y, después del cierre local, solicita en segundo plano el cierre central en `/internal/sessions/logout` mediante HTTP Basic. Un fallo remoto se registra, sin revertir el cierre local ni reintentarse automáticamente.

`POST /api/auth/backchannel-logout` recibe `logout_token` como formulario `application/x-www-form-urlencoded`, sin depender de cookies. Valida la firma y los claims exigidos por SIAU, incluidos `typ=logout+jwt`, `jti`, `sid`, el evento estándar de logout y la ausencia de `nonce`. Elimina idempotentemente todas las sesiones `IDENTITY_HUB` de ese `identitySid`; las sesiones LOCAL permanecen.

Revocar el acceso en SIAU no impide que un usuario híbrido entre por LOCAL. Ese acceso se controla desactivando el usuario en Seg-Trámites.

## Socket.IO

`SessionIoAdapter` autentica la conexión con la misma cookie y resolución de sesión que HTTP. Su `allowRequest` acepta el handshake sin `Origin` o con uno incluido en `trustedOrigins`; CORS usa la UI opcional con credenciales. Este control es independiente del CSRF HTTP.

`SessionGuard` vuelve a resolver la sesión antes de los mensajes; `WsPermissionGuard` aplica los permisos declarados por el evento. Un temporizador por conexión emite `sessionExpired` y desconecta al alcanzar `expiresAt`.

Los eventos de borrado de sesión desconectan sus sockets dentro del mismo proceso. No existe propagación entre instancias: un socket conectado a otra instancia detecta la revocación al enviar un mensaje o termina por expiración. Mientras tanto puede seguir recibiendo eventos.

## Configuración de la integración

La configuración completa y sus valores por defecto están en [`.env.template`](../.env.template), validada al arrancar por `src/config/env.validation.ts`.

- `SEG_TRAMITES_PUBLIC_URL`: URL canónica del backend; determina el callback y el origen público confiable.
- `SEG_TRAMITES_UI_URL`: frontend opcional en otro origen; determina redirecciones y CORS, y agrega su origen a `trustedOrigins`. Si NestJS sirve Angular desde el mismo origen, se omite y las redirecciones usan la URL pública.
- `IDENTITY_HUB_PUBLIC_URL`: autorización pública de SIAU y emisor exacto esperado.
- `IDENTITY_HUB_INTERNAL_URL`: base opcional para token, JWKS, directorio y logout entre servidores; por defecto se utiliza la URL pública de SIAU.
- `OAUTH_CLIENT_ID` y `OAUTH_CLIENT_SECRET`: credenciales del cliente confidencial registrado en SIAU.

El registro en SIAU debe usar la URL pública del backend con `launchUrl=/auth/login`, callback `/auth/callback` en `redirectUris` y `backchannelLogoutUri=/api/auth/backchannel-logout`. Acceder por un origen alternativo no configurado puede provocar rechazos CSRF y del handshake de Socket.IO.
