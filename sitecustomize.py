"""Doble clic en "Control de envios.exe".

Ese .exe es el pythonw.exe oficial (firmado por la Python Software Foundation,
por eso Windows lo deja correr), solo que con otro nombre. Python carga este
archivo al arrancar. Si se abrió sin indicar un script, como pasa con el doble
clic, vuelve a abrirse con abrir.py y este proceso termina. Con un script
indicado no hace nada.
"""
import os
import sys

_argv = getattr(sys, "orig_argv", None) or getattr(sys, "argv", None) or []
if len(_argv) <= 1:
    import subprocess

    _here = os.path.dirname(os.path.abspath(__file__))
    subprocess.Popen([sys.executable, os.path.join(_here, "abrir.py")], close_fds=True)
    os._exit(0)
