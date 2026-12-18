# Control de envíos en la nube (Cloudflare)

La versión 1.5 lleva el sistema a Cloudflare. La página y las reglas son las mismas de la versión de la PC, pero los datos viven en Cloudflare: el sistema se abre desde cualquier teléfono o computadora con internet y no hace falta dejar una PC encendida.

Está armada y probada en esta PC, **sin publicar**. La publica el dueño de la cuenta de Cloudflare, con los pasos de abajo. La versión de la PC sigue igual.

## Qué cambia para la oficina

- **Entrar.** El sistema se abre en su dirección de internet (la de `workers.dev` o un dominio propio, por ejemplo `envios.nextcargove.com`). Cada persona entra con su nombre y su PIN, como en la PC.
- **Teléfonos y computadoras.** Cada equipo se autoriza una sola vez. La administración toca «Teléfonos» (en un teléfono: Menú > «Usar desde otro teléfono»), escribe un nombre («Teléfono de Ana») y toca «Crear código»: sale un código de 8 números con su QR. Sirve una sola vez y vence en 15 minutos. En el equipo nuevo se escanea el QR con la cámara, o se abre la dirección y se escriben los 8 números.
- **Quitar el permiso.** Si se pierde un teléfono, la administración toca «Quitar el permiso» en esa misma lista. Ese equipo deja de abrir el sistema en su siguiente acción, aunque tuviera la sesión abierta.
- **Respaldo.** No hay copias automáticas a la vista. La administración toca Ajustes > Respaldo > «Descargar respaldo» y guarda el .zip en un pendrive o en Drive. Lleva los envíos, los cobros, las tasas, la bitácora, las personas (sin PIN) y las fotos.
- **Actualizaciones.** No hay botón «Actualizar»: la nube cambia de versión cuando se publica una nueva.
- **Tasa del BCV.** Cloudflare la busca cada tres horas: a las 2:07, 5:07, 8:07 y 11:07, a. m. y p. m., hora de Venezuela. Si no la consigue, se escribe a mano, como en la PC.
- **Hora.** Las fechas de los envíos y el cierre del día van en hora de Venezuela (UTC−4).
- **Internet.** Sin conexión no se puede usar. Para una oficina sin internet estable, la versión de la PC sigue siendo la opción.

## Publicarla

Lo hace el dueño de la cuenta de Cloudflare, en esta PC, desde la carpeta del programa. Hace falta Node.js 20 o más nuevo (esta PC tiene el 24). La primera vez, `npx` pregunta si instala `wrangler`, el programa de Cloudflare: responde que sí.

1. Arma la página (copia `static/` a `nube/publico` con sus cabeceras de seguridad):
   ```
   node nube/armar.js
   ```
2. Entra a la cuenta. Se abre el navegador para aceptar; la contraseña se escribe ahí, nunca en la consola:
   ```
   cd nube
   npx wrangler login
   ```
3. Activa R2, donde van las fotos: en el panel de Cloudflare (dash.cloudflare.com), R2 > activar. Puede pedir una tarjeta aunque no se pase de lo gratis. Después crea el depósito:
   ```
   npx wrangler r2 bucket create control-envios-fotos
   ```
4. Publica. Al final dice la dirección, `https://control-envios.<tu-subdominio>.workers.dev`:
   ```
   npx wrangler deploy
   ```
5. Pon la clave de registro. Pide una clave: escribe una de 16 letras o más y guárdala en un gestor de contraseñas. Con ella se crea la primera administración y se recupera el acceso si se olvida su PIN. Nunca va en el código ni en `wrangler.toml`:
   ```
   npx wrangler secret put REGISTRO
   ```
6. Abre la dirección. Pide la clave de registro, tu nombre, el nombre de la oficina y tu PIN. Ese equipo queda autorizado como «Primer equipo».
7. Si la oficina viene de la PC, trae sus datos ahora (siguiente sección) y después pon los PIN. Si empieza de cero, agrega a cada persona en Ajustes > Personas y PIN.

Para publicar una versión nueva: corre las pruebas, `node nube/armar.js` y, desde `nube`, `npx wrangler deploy`. Los datos no se tocan.

## Pasar los datos de la PC a la nube

1. En la PC de la oficina (versión 1.4), Ajustes > «Descargar respaldo». Baja un .zip con la base y las fotos.
2. En la nube, como administración: Ajustes > «Traer los datos de la PC» > «Elegir el respaldo», elige ese .zip y toca «Traer los datos».
3. Llegan los envíos con sus mismos números, los cobros, las tasas, las fotos y la bitácora. Las personas llegan con su nombre pero sin PIN, porque la PC no guarda los PIN de una forma que se pueda pasar. En Ajustes > Personas y PIN ponle uno nuevo a cada una.

- Solo se puede traer a una nube que todavía no tiene envíos.
- Mientras se traen, nadie puede registrar envíos.
- Si se corta la conexión, arriba aparece «Los datos de la PC quedaron a medio traer». Toca «Seguir», elige el mismo .zip y toca «Traer los datos» otra vez: sigue donde quedó.
- Mientras no termine, «Deshacer lo traído» quita de la nube todo lo que llegó. El .zip de la PC no cambia.
- El plan gratis deja escribir 100.000 filas por día. Una oficina con muchos envíos puede pasarse: si se corta por eso, se sigue después de las 8 p. m., hora de Venezuela, cuando el tope vuelve a cero.

## Si se olvida el PIN

- Un empleado: la administración le da uno nuevo en Ajustes > Personas y PIN > «Nuevo PIN».
- La administración: en la entrada, «Recuperar el acceso de la administración» (en un equipo sin permiso, «Primera vez o recuperar el acceso»). Pide la clave de registro, el nombre tal como está en el sistema y un PIN nuevo. Si el equipo no estaba autorizado, queda autorizado como «Equipo de recuperación».

## Dominio propio (opcional)

Si el dominio está en la misma cuenta de Cloudflare (por ejemplo `nextcargove.com`): Workers y Pages > control-envios > Configuración > Dominios y rutas > Agregar > Dominio personalizado, y escribe `envios.nextcargove.com`. Cloudflare pone el certificado solo.

Cada dirección guarda sus propias cookies: los equipos autorizados en la de `workers.dev` hay que autorizarlos otra vez en la nueva. Conviene elegir la dirección antes de empezar.

Cuando el dominio funcione, apaga la dirección de `workers.dev` en esa misma pantalla: así todo entra por el dominio y sus ajustes de seguridad.

## Seguridad que conviene poner en el panel

La nube ya frena los intentos:

- PIN: 5 errados bloquean ese equipo y ese nombre 5 minutos, y después el doble cada vez.
- Códigos de equipo: 10 intentos por conexión cada 15 minutos y 200 por hora entre todos.
- Clave de registro: 5 intentos por conexión cada 15 minutos y 50 por hora entre todos.

El tope entre todos protege los códigos, pero alguien que pruebe códigos sin parar puede dejar a la oficina una hora sin poder autorizar equipos nuevos (los que ya están siguen entrando). Y cada pedido, aunque se rechace, cuenta para el tope diario del plan gratis. Con dominio propio, dos ajustes lo frenan antes de que llegue a la nube:

1. Seguridad > WAF > Reglas de límite de velocidad: una regla (el plan gratis deja una) para las rutas `/api/equipo`, `/api/entrar` y `/api/configurar`, por dirección IP, que bloquee a quien pase de unos 20 pedidos en 10 segundos. Si el panel no deja poner las tres, pon `/api/equipo`, la de los códigos. No la pongas para todo `/api/`: al traer los datos de la PC la página manda muchos pedidos seguidos y la regla los cortaría.
2. SSL/TLS > Certificados perimetrales > «Usar siempre HTTPS». La nube ya manda a https lo que pasa por ella; esto lo hace también con la página.

La clave de registro solo la conoce el dueño de la cuenta: quien la tenga puede volverse administración.

## Lo que cuesta

Para una oficina alcanza el plan gratis. Sus topes, según la documentación de Cloudflare (diciembre de 2026):

| Pieza | Plan gratis |
|---|---|
| Pedidos al sistema (Workers) | 100.000 por día |
| Base de datos (Durable Objects con SQLite) | 100.000 pedidos, 5 millones de filas leídas y 100.000 escritas por día; 5 GB en total |
| Fotos (R2) | 10 GB (unas 30.000 fotos) |
| La página | sin límite |
| Tareas programadas | la tasa del BCV usa 1 de 5 |

Los topes del día vuelven a cero a las 00:00 UTC, las 8 p. m. en Venezuela. Si un día se pasan, la nube no contesta hasta esa hora. Una oficina usa una parte pequeña: la página pide datos al abrirla, al volver a ella y al guardar, y no pregunta sola cada tantos segundos. Quien mande muchísimos pedidos a propósito sí podría gastar el tope del día: la regla de la sección anterior frena a quien lo intente con los códigos y el PIN.

## Cómo está hecha

- `nube/worker.js`: la entrada. Sirve la página y pasa lo de `/api/` a la clase `Oficina`, un Durable Object con SQLite que guarda todo y atiende cada pedido: sesiones, equipos y códigos, envíos, cobros, fotos en R2, respaldo, traer los datos de la PC y la tasa del BCV (cada tres horas, con el cron de `wrangler.toml`).
- `nube/reglas.js`: las reglas de `server.py`, una por una. Las dos versiones contestan lo mismo (lo comprueba `node nube/prueba.js --pc`).
- `nube/base.js`: el esquema, las fechas en hora de Venezuela, los montos en centavos, los nombres y lo que se saca al azar.
- `nube/acceso.js`: los PIN (PBKDF2-SHA256 con sal y una pimienta guardada en la base) y la comparación que no da pistas por el tiempo.
- `nube/bcv.js`: lee la tasa de la página del BCV.
- `nube/armar.js`: arma `nube/publico` desde `static/` y le pone `_headers` (la misma política de seguridad de la PC).
- La página es la misma `static/`. Sabe que está en la nube porque `/api/estado` lo dice (`nube: true`), y así muestra lo de cada versión.
- Lo que la nube guarda de cada equipo: un nombre y la huella de su cookie. De los códigos, solo su huella. Ningún pedido devuelve las huellas ni el PIN, y el respaldo no los lleva.

## Pruebas

```
node nube/prueba.js                 # 18: la nube sola
node nube/prueba.js --pc            # 20: la nube y la PC contestan lo mismo (pide Python 3.14 en la variable PYTHON)
node nube/prueba-qr.mjs             # el código QR
node nube/prueba-respaldo.mjs       # 100: leer y armar respaldos (pide PYTHON)
node nube/prueba.js --servir 8790   # una nube de prueba en esta PC, para usarla en el navegador
```

`--servir` usa el reloj de verdad, un depósito de fotos falso y una página del BCV falsa. Muestra en la consola la clave de registro de prueba.

## Qué se probó y qué falta probar

Probado en esta PC: todas las pruebas de arriba y la página en el navegador como la usaría la oficina. Primera entrada con la clave, código y QR (también con la página ya abierta), quitar el permiso con la sesión abierta y en la pantalla del PIN, la vista de un empleado, Excel, el respaldo, traer los datos de un respaldo de la 1.4 (completo, cortado y seguido, y deshecho), las fotos, el comprobante, los temas claro y oscuro y el tamaño de un teléfono.

Falta probar:

- **En Cloudflare de verdad.** El código nunca ha corrido en Cloudflare: las pruebas lo corren en esta PC, con una imitación de Durable Objects y de R2. `wrangler` no está instalado aquí.
- **La tasa del BCV desde Cloudflare.** No se sabe si la página del BCV contesta a los servidores de Cloudflare.
- **Los topes del plan gratis con una oficina real**, sobre todo las filas escritas al traer un respaldo grande, y el tiempo de proceso de cada pedido.
- **En teléfonos de verdad.** Escanear el QR con la cámara, «Agregar a pantalla de inicio» y que el permiso del equipo dure (la cookie es de 400 días y se renueva al usarlo).
