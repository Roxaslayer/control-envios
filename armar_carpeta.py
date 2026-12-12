"""Arma la carpeta lista para llevar a la oficina.

Uso:  python armar_carpeta.py <carpeta de Python 3.14 instalado> <carpeta de segno> <destino>

Además de la carpeta, deja al lado el zip que se publica en GitHub
(ControlEnvios-NextCargo-v<versión>.zip, todo dentro de ControlEnvios/) y su
huella SHA-256 (.sha256). El programa instalado descarga ese zip para actualizarse.

Usa los archivos del Python oficial tal cual (firmados por la Python Software
Foundation) para que Smart App Control de Windows 11 deje correr el programa.
Un .exe hecho con PyInstaller no lleva firma y Windows lo bloquea.

Resultado:
  destino/
    Control de envios.exe   pythonw.exe con otro nombre (la firma sigue valida)
    python3*.dll, vcruntime*.dll, *.pyd ...   el resto del Python oficial
    python314.zip            biblioteca estándar
    python314._pth           dice a Python dónde buscar
    app/                     el sistema (server.py, escritorio.py, static/, segno/)
    LEEME.txt
    datos/                   se crea al abrirlo por primera vez
"""
import hashlib
import re
import shutil
import sys
import zipfile
from pathlib import Path

# Lo que el sistema no usa queda fuera para que la carpeta pese menos
# (sirve http simple en la red de la oficina: sin SSL, asyncio ni compresión lzma/bz2/zstd).
SKIP_LIB = {"site-packages", "test", "tests", "idlelib", "tkinter", "turtledemo", "ensurepip",
            "venv", "lib2to3", "pydoc_data", "__pycache__", "__phello__", "_pyrepl",
            "asyncio", "multiprocessing", "unittest", "xmlrpc", "wsgiref", "curses", "dbm"}
SKIP_DLL = ("_tkinter", "tcl", "tk", "_test", "xxlimited", "_ctypes_test", "_testcapi",
            "libssl", "_ssl", "libcrypto", "_hashlib", "_zstd", "_lzma", "_bz2", "_asyncio", "_multiprocessing",
            "_overlapped", "_remote_debugging", "_wmi", "winsound", "libtommath",
            "_testinternalcapi", "_testbuffer", "_testimportmultiple", "_testmultiphase",
            "_testsinglephase", "_testclinic", "_testconsole", "_testlimitedcapi")
APP_FILES = ("server.py", "escritorio.py", "actualizar.py", "abrir.py", "sitecustomize.py",
             "icono.ico")


def main():
    home, segno_dir, dest = (Path(a) for a in sys.argv[1:4])
    here = Path(__file__).resolve().parent
    ver = f"python{sys.version_info.major}{sys.version_info.minor}"
    if not (home / f"{ver}.dll").exists():
        sys.exit(f"No encuentro {ver}.dll en {home}")
    if dest.exists():
        sys.exit(f"{dest} ya existe; bórralo o elige otro destino")
    dest.mkdir(parents=True)

    shutil.copy2(home / "pythonw.exe", dest / "Control de envios.exe")
    for name in ("python3.dll", f"{ver}.dll", "vcruntime140.dll", "vcruntime140_1.dll"):
        if (home / name).exists():
            shutil.copy2(home / name, dest / name)
    shutil.copy2(home / "LICENSE.txt", dest / "LICENCIA-PYTHON.txt")
    for f in (home / "DLLs").iterdir():
        if f.suffix.lower() in (".pyd", ".dll") and not f.name.lower().startswith(SKIP_DLL):
            shutil.copy2(f, dest / f.name)

    with zipfile.ZipFile(dest / f"{ver}.zip", "w", zipfile.ZIP_DEFLATED) as z:
        lib = home / "Lib"
        for f in sorted(lib.rglob("*.py")):
            rel = f.relative_to(lib)
            if SKIP_LIB.intersection(rel.parts):
                continue
            z.write(f, rel.as_posix())

    (dest / f"{ver}._pth").write_text(f"{ver}.zip\n.\napp\nimport site\n", encoding="ascii")

    app = dest / "app"
    app.mkdir()
    for name in APP_FILES:
        shutil.copy2(here / name, app / name)
    shutil.copytree(here / "static", app / "static")
    shutil.copytree(segno_dir, app / "segno",
                    ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    for lic in sorted(segno_dir.parent.glob("segno-*.dist-info/licenses/LICENSE"))[-1:]:
        shutil.copy2(lic, app / "segno" / "LICENSE")
    if (here / "LEEME.txt").exists():
        shutil.copy2(here / "LEEME.txt", dest / "LEEME.txt")
    print("Carpeta lista:", dest)
    make_release_zip(here, dest)


def make_release_zip(here, dest):
    """El zip para GitHub: rutas con "/" y todo dentro de ControlEnvios/."""
    version = re.search(r'^VERSION = "([\d.]+)"', (here / "server.py").read_text("utf-8"), re.M)[1]
    zpath = dest.parent / f"ControlEnvios-NextCargo-v{version}.zip"
    with zipfile.ZipFile(zpath, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for f in sorted(dest.rglob("*")):
            if f.is_file():
                z.write(f, "ControlEnvios/" + f.relative_to(dest).as_posix())
    sha = hashlib.sha256(zpath.read_bytes()).hexdigest()
    (zpath.parent / (zpath.name + ".sha256")).write_text(f"{sha}  {zpath.name}\n", encoding="ascii")
    print("Zip listo:", zpath, zpath.stat().st_size, "bytes, sha256", sha)


if __name__ == "__main__":
    main()
