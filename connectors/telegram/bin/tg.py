#!/usr/bin/env python3
"""Fast launcher for telegram.py.

Parsing the ~21k-line CLI from source costs ~0.27s on every hot-path
invocation (send/watch/ack). This tiny launcher execs a cached bytecode
image of telegram.py when it provably matches the source (size +
mtime_ns + interpreter magic in a sidecar), and falls back to compiling
the source otherwise. __file__ is set to telegram.py so every path the
CLI derives from it (skill dir, state, self-restart) is unchanged.
"""
import importlib.util
import json
import marshal
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
_SRC = os.path.join(_HERE, "telegram.py")
_CACHE_DIR = os.path.join(_HERE, "__pycache__")
_CACHE = os.path.join(_CACHE_DIR, "telegram-fast.pyc")
_META = os.path.join(_CACHE_DIR, "telegram-fast.json")


def _load_code():
    st = os.stat(_SRC)
    want = {"size": st.st_size, "mtime_ns": st.st_mtime_ns,
            "magic": importlib.util.MAGIC_NUMBER.hex()}
    try:
        with open(_META, encoding="utf-8") as fh:
            meta = json.load(fh)
        if meta == want:
            with open(_CACHE, "rb") as fh:
                return marshal.loads(fh.read())
    except Exception:
        pass
    with open(_SRC, encoding="utf-8") as fh:
        code = compile(fh.read(), _SRC, "exec")
    try:
        os.makedirs(_CACHE_DIR, exist_ok=True)
        tmp = _CACHE + ".tmp%d" % os.getpid()
        with open(tmp, "wb") as fh:
            fh.write(marshal.dumps(code))
        os.replace(tmp, _CACHE)
        tmp = _META + ".tmp%d" % os.getpid()
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(want, fh)
        os.replace(tmp, _META)
    except Exception:
        pass
    return code


if __name__ == "__main__":
    sys.argv[0] = _SRC
    _globals = {"__name__": "__main__", "__file__": _SRC,
                "__builtins__": __builtins__}
    exec(_load_code(), _globals)
