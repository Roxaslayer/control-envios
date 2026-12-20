"""Control de envíos 2.0: ya no tiene un sistema propio.

Desde la 2.0, Control de envíos es la copia de la oficina del sistema de Next Cargo
(el repositorio NextCargo-Aduana, nube/copia.js): el mismo sistema de app.nextcargove.com,
corriendo en esta PC con Node, que sigue trabajando sin internet y se pone al día solo.
escritorio.py lo arranca y lo vigila.

Este archivo se llama server.py porque así lo busca el actualizador (actualizar.py y el de
la 1.4): de aquí lee la versión del paquete. Sus datos siguen en datos/, junto al .exe:
    datos/envios.db, datos/fotos/   lo de la 1.4 (solo se lee, para pasarlo al sistema una vez)
    datos/sistema/                  la copia del sistema (su base, sus archivos y su llave)
"""
import sys
from pathlib import Path

APP_NAME = "Control de envíos"
VERSION = "2.0"


def base_dir() -> Path:
    """Carpeta donde vive el programa (y su carpeta datos/)."""
    here = Path(__file__).resolve().parent
    # Carpeta portátil: "Control de envios.exe" (Python firmado) y el código en app/.
    if here.name == "app" and any(here.parent.glob("python3*._pth")):
        return here.parent
    return here


DATA_DIR = base_dir() / "datos"
SISTEMA_DATOS = DATA_DIR / "sistema"
NODE = base_dir() / "node" / "node.exe"
COPIA = base_dir() / "sistema" / "nube" / "copia.js"

if __name__ == "__main__":
    sys.exit("Ábralo con abrir.py")
