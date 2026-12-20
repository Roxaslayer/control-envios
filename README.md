# Control de envíos · Next Cargo

Registro de los envíos que salen y llegan a una oficina de encomiendas (Zoom, Tealca, Next Cargo), con los datos de remitente y destinatario, montos y estado. Corre en la PC de la oficina; los teléfonos lo abren por el wifi. Los datos se quedan en esa PC, en la carpeta `datos`.

Desde la 1.5 también puede correr en Cloudflare, con la misma página: se abre desde cualquier lugar con internet y cada teléfono o computadora se autoriza con un código de la administración. Cómo publicarla y cómo pasar los datos de la PC: [NUBE.md](NUBE.md). Está armada y probada aquí, sin publicar.

Desde la 1.4: cada persona entra con su nombre y su PIN (administración o empleado) y queda una bitácora de quién hizo qué; avisos por WhatsApp con el mensaje listo; fotos del paquete y de la guía; cierre del día por moneda y forma de pago con la tasa del BCV; etiqueta para el paquete; rastreo en Zoom; atajos del teclado y ayuda en cada pantalla.

## Descargar

La versión más reciente está en [Releases](https://github.com/Roxaslayer/control-envios/releases/latest): descarga `ControlEnvios-NextCargo-vX.Y.zip`.

- **Primera vez:** descomprime el zip en Documentos y abre `ControlEnvios\Control de envios.exe`. Las instrucciones completas están en `LEEME.txt`, dentro de la carpeta.
- **Ya lo tienes (v1.3 o más nueva):** en el sistema, Ajustes > Actualizaciones > Actualizar. Se descarga, se instala encima y se reinicia solo.
- **Tienes la v1.2 o anterior:** cierra el sistema (ícono junto al reloj > Salir) y arrastra la carpeta `ControlEnvios` del zip encima de la tuya, eligiendo "Reemplazar". La carpeta `datos` no viene en el zip, así que no se toca.

## Cómo está hecho

- `server.py`: servidor HTTP y SQLite, solo biblioteca estándar de Python.
- `escritorio.py`: el programa de Windows (ícono junto al reloj, ventana, acceso directo).
- `actualizar.py`: busca la última versión en GitHub, la descarga con `curl.exe` de Windows, revisa su huella SHA-256 y la instala encima sin tocar `datos`.
- `static/`: la interfaz (HTML, CSS y JavaScript sin dependencias). La misma página sirve a la PC y a la nube: `/api/estado` le dice dónde está. `qr.js` dibuja los códigos QR, `respaldo.js` lee y arma los respaldos .zip y `traer.js` lleva un respaldo de la PC a la nube.
- `nube/`: la versión en Cloudflare (Worker, Durable Object con SQLite, R2 para las fotos). Ver [NUBE.md](NUBE.md).
- `armar_carpeta.py`: arma la carpeta portátil sobre el Python oficial firmado, para que Smart App Control de Windows 11 lo deje abrir, y el zip para publicar. La carpeta no lleva OpenSSL; el PIN se cifra igual con PBKDF2 (hay una versión en Python puro).
- `pruebas.py`: pruebas del servidor de verdad en un puerto libre, con una carpeta de datos temporal. `py -3.14 pruebas.py`. No va en la carpeta portátil.
- `nube/prueba.js` y compañía: las pruebas de la nube, y que la nube y la PC contesten lo mismo (`node nube/prueba.js --pc`). La lista está en NUBE.md.

## Publicar una versión nueva

1. Corre las pruebas: `py -3.14 pruebas.py`.
2. Sube `VERSION` en `server.py` (por ejemplo `"1.5"`).
3. Arma la carpeta y el zip:
   ```
   py -3.14 armar_carpeta.py <carpeta de Python 3.14> <carpeta de segno> <destino>\ControlEnvios
   ```
4. Crea un release con la etiqueta `v1.5` y adjunta `ControlEnvios-NextCargo-v1.5.zip` y su `.sha256`.

Las oficinas ven el aviso de versión nueva dentro del sistema. Solo se instala desde la PC principal y solo si el número de versión es mayor que el instalado.

La nube se publica aparte, con `wrangler`: ver [NUBE.md](NUBE.md).

## La 2.0: el sistema de Next Cargo

Desde la 2.0, Control de envíos es la copia de la oficina del sistema de Next Cargo (repositorio NextCargo-Aduana, `nube/copia.js`), que trabaja sin internet y se pone al día con https://app.nextcargove.com. La 1.4 la instala con su propio «Actualizar»; lo que tenía (`datos/envios.db` y `datos/fotos`) pasa solo al sistema una vez, cuando se conecta la PC con su llave. La carpeta `v2/` tiene su programa de Windows (`escritorio.py`: abre `node.exe` con la copia, lo vigila y lo cierra al salir) y su `LEEME.txt`.

```
py -3.14 armar_carpeta.py --v2 <carpeta de Python 3.14> <destino>\ControlEnvios --sistema <repo NextCargo-Aduana> --node "C:\Program Files\nodejs\node.exe"
```

Antes de publicar una 2.x, la nube tiene que tener la misma versión del sistema (las rutas `/api/copia/traer/…`).
