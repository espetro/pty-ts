# Discriminating probe for the ConPTY interactive defect.
# pywinpty is the mature binding behind many production terminals. If this
# round-trips interactive cmd on the same runner where the zig shim and the
# handwritten C reference both fail, the runner environment is fine and the
# defect lives in our implementations. If pywinpty also fails, the runner
# environment really cannot host interactive ConPTY sessions.
import sys
import time
from winpty import PTY

proc = PTY(80, 24)
proc.spawn("cmd.exe")
deadline = time.time() + 15
buf = ""
writes = 0
tick = 0
while time.time() < deadline:
    try:
        chunk = proc.read()
        if chunk:
            buf += chunk
    except Exception:
        pass
    # rewrite every second once output has started: input written before
    # cmd finishes startup can be flushed, so retry like the zig smoke does
    if buf and writes < 15 and tick % 20 == 0:
        proc.write("echo pywinpty-smoke-ok\r")
        writes += 1
    tick += 1
    if "pywinpty-smoke-ok" in buf:
        print("pywinpty probe: echo FOUND")
        print("alive:", proc.isalive())
        sys.exit(0)
    time.sleep(0.05)
print("pywinpty probe: echo missing after", len(buf), "bytes")
print(repr(buf[:300]))
sys.exit(1)
