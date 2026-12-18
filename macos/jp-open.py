"""ChatGPT desktop custom file handler. Only accept existing local paths."""
import json
import os
from pathlib import Path
import sys

VIEWER = str(Path.home() / "Applications/JPSTLViewer.app")
CODE = "/Applications/Visual Studio Code.app"
CLI = CODE + "/Contents/Resources/app/bin/code"
MODELS = {".3mf", ".glb", ".stl", ".step", ".stp", ".iges", ".igs"}
SOURCES = {".py", ".pyi", ".pyw", ".ts", ".tsx", ".mts", ".cts"}


def command(path, location=None):
    if not path.is_absolute() or not path.exists():
        raise ValueError("ローカルの絶対パスを指定してください")
    name = str(path)
    ext = path.suffix.lower()
    if path.is_file() and ext in MODELS:
        return ["/usr/bin/open", "-a", VIEWER, name]
    if path.is_file() and ext in SOURCES:
        if isinstance(location, dict) and os.access(CLI, os.X_OK):
            line, col = location.get("line"), location.get("column", 1)
            if all(type(n) is int and n > 0 for n in (line, col)):
                return [CLI, "--goto", f"{name}:{line}:{col}"]
        return ["/usr/bin/open", "-a", CODE, name]
    return ["/usr/bin/open", name]


if __name__ == "__main__":
    data = json.loads(sys.argv[1])
    args = command(Path(data["path"]), data.get("location"))
    os.execv(args[0], args)
