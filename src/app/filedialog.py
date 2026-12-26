"""Native file dialogs, each in a helper process so it cannot block the server.

ask(kind, title, types, initialdir, initialfile, defext) -> list of chosen paths ([] = cancelled)
  kind   "open" (one file), "many" (several files), "save", "folder"
  types  [("Label", "*.png *.jpg"), ...]

Windows: Tk's dialogs (the Windows ones). Linux: zenity (GNOME and most desktops) or kdialog (KDE) when they are
installed, otherwise Qt's dialog (bundled with the Linux build), otherwise Tk.
"""
import json
import os
import shutil
import subprocess
from pathlib import Path

from . import config


def _tk_code(kind, title, types, initialdir, initialfile, defext):
    fn = {"open": "askopenfilename", "many": "askopenfilenames", "save": "asksaveasfilename",
          "folder": "askdirectory"}[kind]
    kw = [f"title={title!r}"]
    if initialdir:
        kw.append(f"initialdir={initialdir!r}")
    if kind == "save" and initialfile:
        kw.append(f"initialfile={initialfile!r}")
    if kind == "save" and defext:
        kw.append(f"defaultextension={defext!r}")
    if kind != "folder" and types:
        kw.append(f"filetypes={list(types)!r}")
    out = "print('\\n'.join(f) if f else '')" if kind == "many" else "print(f or '')"
    return ("import tkinter as tk\nfrom tkinter import filedialog as fd\nr=tk.Tk();r.withdraw();r.attributes('-topmost',True)\n"
            f"f=fd.{fn}({', '.join(kw)})\n{out}")


def _qt_code(kind, title, types, initialdir, initialfile, defext):
    filt = ";;".join(f"{lab} ({pat})" for lab, pat in types) if types else ""
    start = str(Path(initialdir or "") / (initialfile or "")) if (initialdir or initialfile) else ""
    call = {"open": f"QFileDialog.getOpenFileName(None, T, S, F)[0]",
            "many": f"QFileDialog.getOpenFileNames(None, T, S, F)[0]",
            "save": f"QFileDialog.getSaveFileName(None, T, S, F)[0]",
            "folder": "QFileDialog.getExistingDirectory(None, T, S)"}[kind]
    return ("import sys\nfrom PyQt6.QtWidgets import QApplication, QFileDialog\napp=QApplication(sys.argv[:1])\n"
            f"T={title!r}\nS={start!r}\nF={filt!r}\nf={call}\n"
            + ("print('\\n'.join(f))" if kind == "many" else "print(f or '')"))


def _run(argv, timeout=600):
    r = subprocess.run(argv, capture_output=True, text=True, timeout=timeout, cwd=str(config.ROOT), **config.NO_WINDOW)  # noqa: S603
    if r.returncode and "Traceback" in (r.stderr or ""):        # the Python helper failed (no Qt / Tk)
        raise RuntimeError(r.stderr.strip().splitlines()[-1])
    if r.returncode not in (0, 1) and not r.stdout.strip():
        raise RuntimeError((r.stderr or "").strip().splitlines()[-1] if r.stderr.strip() else f"exit code {r.returncode}")
    return [x for x in r.stdout.strip().splitlines() if x.strip()]


def _zenity(kind, title, types, initialdir, initialfile, defext):
    a = ["zenity", "--file-selection", f"--title={title}"]
    if kind == "folder":
        a.append("--directory")
    if kind == "many":
        a += ["--multiple", "--separator=\n"]
    if kind == "save":
        a += ["--save", "--confirm-overwrite"]
    start = Path(initialdir) if initialdir else None
    if start or initialfile:
        a.append("--filename=" + str((start or Path.cwd()) / (initialfile or "")) + ("" if initialfile else os.sep))
    for lab, pat in types or []:
        a.append(f"--file-filter={lab} | {pat}")
    return a


def _kdialog(kind, title, types, initialdir, initialfile, defext):
    start = str(Path(initialdir or Path.home()) / (initialfile or ""))
    filt = "\n".join(f"{pat}|{lab}" for lab, pat in types or [])
    if kind == "folder":
        return ["kdialog", "--title", title, "--getexistingdirectory", start]
    if kind == "save":
        return ["kdialog", "--title", title, "--getsavefilename", start, filt]
    a = ["kdialog", "--title", title, "--getopenfilename", start, filt]
    if kind == "many":
        a[3:3] = ["--multiple", "--separate-output"]
    return a


def ask(kind, title="Choose a file", types=None, initialdir=None, initialfile=None, defext=None):
    types = [t for t in (types or []) if t]
    args = (kind, title, types, initialdir, initialfile, defext)
    if os.name == "nt":
        return _run(config.python_code_command(_tk_code(*args)))
    errors = []
    tries = []
    if shutil.which("zenity"):
        tries.append(lambda: _run(_zenity(*args)))
    if shutil.which("kdialog"):
        tries.append(lambda: _run(_kdialog(*args)))
    tries.append(lambda: _run(config.python_code_command(_qt_code(*args))))
    tries.append(lambda: _run(config.python_code_command(_tk_code(*args))))
    for t in tries:
        try:
            out = t()
        except Exception as e:  # noqa: BLE001
            errors.append(str(e))
            continue
        if kind == "save" and out and defext and not Path(out[-1]).suffix:
            out[-1] += defext
        return out
    raise RuntimeError("; ".join(errors) or "no file dialog available")


if __name__ == "__main__":      # python -m app.filedialog open "Title" '[["Pictures","*.png"]]'
    import sys
    print(json.dumps(ask(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else "Choose",
                         json.loads(sys.argv[3]) if len(sys.argv) > 3 else None)))
