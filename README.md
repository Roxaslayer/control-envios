# Control de envíos · Next Cargo

Registro de los envíos que salen y llegan a una oficina de encomiendas (Zoom, Tealca, Next Cargo), con los datos de remitente y destinatario, montos y estado. Corre en la PC de la oficina; los teléfonos lo abren por el wifi. Los datos se quedan en esa PC, en la carpeta `datos`.

## Descargar

La versión más reciente está en [Releases](https://github.com/Roxaslayer/control-envios/releases/latest): descarga `ControlEnvios-NextCargo-vX.Y.zip`.

- **Primera vez:** descomprime el zip en Documentos y abre `ControlEnvios\Control de envios.exe`. Las instrucciones completas están en `LEEME.txt`, dentro de la carpeta.
- **Ya lo tienes (v1.3 o más nueva):** en el sistema, Ajustes > Actualizaciones > Actualizar. Se descarga, se instala encima y se reinicia solo.
- **Tienes la v1.2 o anterior:** cierra el sistema (ícono junto al reloj > Salir) y arrastra la carpeta `ControlEnvios` del zip encima de la tuya, eligiendo "Reemplazar". La carpeta `datos` no viene en el zip, así que no se toca.

## Cómo está hecho

- `server.py`: servidor HTTP y SQLite, solo biblioteca estándar de Python.
- `escritorio.py`: el programa de Windows (ícono junto al reloj, ventana, acceso directo).
- `actualizar.py`: busca la última versión en GitHub, la descarga con `curl.exe` de Windows, revisa su huella SHA-256 y la instala encima sin tocar `datos`.
- `static/`: la interfaz (HTML, CSS y JavaScript sin dependencias).
- `armar_carpeta.py`: arma la carpeta portátil sobre el Python oficial firmado, para que Smart App Control de Windows 11 lo deje abrir, y el zip para publicar.

## Publicar una versión nueva

1. Sube `VERSION` en `server.py` (por ejemplo `"1.4"`).
2. Arma la carpeta y el zip:
   ```
   py -3.14 armar_carpeta.py <carpeta de Python 3.14> <carpeta de segno> <destino>\ControlEnvios
   ```
3. Crea un release con la etiqueta `v1.4` y adjunta `ControlEnvios-NextCargo-v1.4.zip` y su `.sha256`.

Las oficinas ven el aviso de versión nueva dentro del sistema. Solo se instala desde la PC principal y solo si el número de versión es mayor que el instalado.
