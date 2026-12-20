"""Arma la carpeta lista para llevar a la oficina.

Uso:  python armar_carpeta.py <carpeta de Python 3.14 instalado> <carpeta de segno> <destino>
La 2.0 (el sistema de Next Cargo):
      python armar_carpeta.py --v2 <carpeta de Python 3.14> <destino> --sistema <repo NextCargo-Aduana> --node <node.exe>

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
    if "--v2" in sys.argv:
        return main_v2()
    home, segno_dir, dest = (Path(a) for a in sys.argv[1:4])
    here = Path(__file__).resolve().parent
    copy_python(home, dest)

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
    make_release_zip(here / "server.py", dest)


def copy_python(home, dest):
    """El Python oficial tal cual (firmado), con el nombre del programa y su biblioteca en un zip."""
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


# ---- la 2.0: el sistema de Next Cargo (copia de la oficina) ----------------
# py -3.14 armar_carpeta.py --v2 <carpeta de Python 3.14> <destino> --sistema <repo NextCargo-Aduana> --node <node.exe>
#
#   destino/
#     Control de envios.exe, python3*.dll, python314.zip ...   el mismo Python firmado de la 1.4
#     app/        server.py (solo la versión), escritorio.py, abrir.py, actualizar.py: el programa
#     node/       node.exe oficial (firmado por la OpenJS Foundation) y su licencia
#     sistema/    VERSION y nube/: la copia de la oficina (copia.js) y la página armada (nube/publico)
#     LEEME.txt
#     datos/      no viene en el paquete: allí quedan los datos de la 1.4 y los del sistema

V2_APP = (("v2/server.py", "server.py"), ("v2/escritorio.py", "escritorio.py"), ("abrir.py", "abrir.py"),
          ("actualizar.py", "actualizar.py"), ("sitecustomize.py", "sitecustomize.py"), ("icono.ico", "icono.ico"))
# De nube/ del sistema: lo que no corre en la copia queda fuera (las pruebas y lo de publicar en Cloudflare).
V2_SIN = {"prueba.js", "publicar.js", "admin.js", "respaldo.js", "armar.js"}


def main_v2():
    import argparse
    import subprocess
    a = argparse.ArgumentParser()
    a.add_argument("--v2", action="store_true")
    a.add_argument("home", type=Path)
    a.add_argument("dest", type=Path)
    a.add_argument("--sistema", type=Path, required=True)
    a.add_argument("--node", type=Path, required=True)
    args = a.parse_args()
    here = Path(__file__).resolve().parent
    nube = args.sistema / "nube"
    if not (nube / "copia.js").is_file():
        sys.exit(f"No encuentro nube/copia.js en {args.sistema}")
    if not args.node.is_file():
        sys.exit(f"No encuentro {args.node}")
    # La página que sirve la copia, armada desde web/ del sistema.
    r = subprocess.run([str(args.node), str(nube / "armar.js")], capture_output=True, text=True, encoding="utf-8")
    if r.returncode != 0:
        sys.exit("No se pudo armar la página del sistema:\n" + r.stdout + r.stderr)

    copy_python(args.home, args.dest)
    app = args.dest / "app"
    app.mkdir()
    for src, name in V2_APP:
        shutil.copy2(here / src, app / name)
    (args.dest / "node").mkdir()
    shutil.copy2(args.node, args.dest / "node" / "node.exe")
    if (args.node.parent / "LICENSE").is_file():
        shutil.copy2(args.node.parent / "LICENSE", args.dest / "node" / "LICENCIA-NODE.txt")
    sis = args.dest / "sistema"
    (sis / "nube").mkdir(parents=True)
    shutil.copy2(args.sistema / "VERSION", sis / "VERSION")
    for f in sorted(nube.glob("*.js")):
        if f.name not in V2_SIN:
            shutil.copy2(f, sis / "nube" / f.name)
    shutil.copy2(nube / "package.json", sis / "nube" / "package.json")
    shutil.copytree(nube / "conectar", sis / "nube" / "conectar")
    shutil.copytree(nube / "publico", sis / "nube" / "publico")
    shutil.copy2(here / "v2" / "LEEME.txt", args.dest / "LEEME.txt")
    print("Carpeta lista:", args.dest)
    make_release_zip(here / "v2" / "server.py", args.dest)


def make_release_zip(server_py, dest):
    """El zip para GitHub: rutas con "/" y todo dentro de ControlEnvios/."""
    version = re.search(r'^VERSION = "([\d.]+)"', server_py.read_text("utf-8"), re.M)[1]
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
