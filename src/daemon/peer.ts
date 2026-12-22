import { dlopen, ptr } from "bun:ffi";

/**
 * Which user is at the other end of a Unix socket (PLAN §22). Bun has no API for it, so this asks the C library:
 * `SO_PEERCRED` on Linux, `getpeereid` on macOS.
 */

const SOL_SOCKET = 1;
const SO_PEERCRED = 17;

type PeerUid = (fd: number) => number | null;

function load(): PeerUid {
  if (process.platform === "darwin") {
    const { symbols } = dlopen("libSystem.B.dylib", {
      getpeereid: { args: ["i32", "ptr", "ptr"], returns: "i32" },
    });
    return (fd) => {
      const uid = new Uint32Array(1);
      const gid = new Uint32Array(1);
      return symbols.getpeereid(fd, ptr(uid), ptr(gid)) === 0 ? uid[0]! : null;
    };
  }
  const { symbols } = dlopen("libc.so.6", {
    getsockopt: { args: ["i32", "i32", "i32", "ptr", "ptr"], returns: "i32" },
  });
  return (fd) => {
    // struct ucred { pid, uid, gid }
    const cred = new Uint32Array(3);
    const size = new Uint32Array([cred.byteLength]);
    const r = symbols.getsockopt(fd, SOL_SOCKET, SO_PEERCRED, ptr(cred), ptr(size));
    return r === 0 ? cred[1]! : null;
  };
}

/** Reads the peer's uid from a socket's descriptor; null when this system can't tell. */
export function peerUidReader(): PeerUid | null {
  try {
    return load();
  } catch {
    return null;
  }
}
