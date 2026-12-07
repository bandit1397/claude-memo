"""
현장 메모 암호화 도우미 (AES-256-GCM)

- 데이터 열쇠(DK): 무작위 32바이트. 메모·첨부파일은 이 열쇠로 암호화
- DK는 디스크에 그대로 두지 않고, 비밀번호와 복구 코드로 각각 '포장(wrap)'해서 저장
- 비밀번호 → 열쇠 변환은 scrypt (대입 공격을 느리게 함)
"""
import base64
import os
import secrets
import struct

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.scrypt import Scrypt

FIELD_PREFIX = "enc1:"
FILE_MAGIC = b"MEMOENC1"
CHUNK = 1024 * 1024
RECOVERY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # 헷갈리는 0/O, 1/I 제외

__all__ = ["Cipher", "InvalidTag", "derive", "wrap", "unwrap", "new_salt", "new_key",
           "new_recovery_code", "normalize_code", "is_encrypted_file", "b64e", "b64d"]


def b64e(b: bytes) -> str:
    return base64.b64encode(b).decode()


def b64d(s: str) -> bytes:
    return base64.b64decode(s)


def new_salt() -> str:
    return b64e(os.urandom(16))


def new_key() -> bytes:
    return AESGCM.generate_key(bit_length=256)


def derive(secret: str, salt_b64: str) -> bytes:
    return Scrypt(salt=b64d(salt_b64), length=32, n=2 ** 16, r=8, p=1).derive(secret.encode("utf-8"))


def wrap(kek: bytes, dk: bytes) -> str:
    nonce = os.urandom(12)
    return b64e(nonce + AESGCM(kek).encrypt(nonce, dk, b"memo-dk"))


def unwrap(kek: bytes, wrapped_b64: str) -> bytes:
    raw = b64d(wrapped_b64)
    return AESGCM(kek).decrypt(raw[:12], raw[12:], b"memo-dk")  # 틀리면 InvalidTag


def new_recovery_code() -> str:
    raw = "".join(secrets.choice(RECOVERY_ALPHABET) for _ in range(24))
    return "-".join(raw[i:i + 4] for i in range(0, 24, 4))


def normalize_code(code: str) -> str:
    return "".join(ch for ch in (code or "").upper() if ch in RECOVERY_ALPHABET)


def is_encrypted_file(path: str) -> bool:
    try:
        with open(path, "rb") as f:
            return f.read(len(FILE_MAGIC)) == FILE_MAGIC
    except OSError:
        return False


class Cipher:
    def __init__(self, key: bytes):
        self.key = key
        self._a = AESGCM(key)

    # ---- 글자(메모 제목·내용 등)
    def enc(self, s):
        if s is None or s == "" or (isinstance(s, str) and s.startswith(FIELD_PREFIX)):
            return s
        nonce = os.urandom(12)
        return FIELD_PREFIX + b64e(nonce + self._a.encrypt(nonce, str(s).encode("utf-8"), b"field"))

    def dec(self, s):
        if not isinstance(s, str) or not s.startswith(FIELD_PREFIX):
            return s
        raw = b64d(s[len(FIELD_PREFIX):])
        return self._a.decrypt(raw[:12], raw[12:], b"field").decode("utf-8")

    # ---- 파일 (1MB 조각 단위, 조각 순서·잘림 위조 방지)
    def encrypt_file(self, src, dst_path) -> int:
        """src(읽기 가능한 파일 객체)를 암호화해 dst_path에 저장. 원본 크기를 돌려줌."""
        prefix = os.urandom(8)
        total = 0
        tmp = dst_path + ".part"
        try:
            with open(tmp, "wb") as out:
                out.write(FILE_MAGIC + prefix)
                cur = src.read(CHUNK)
                i = 0
                while True:
                    nxt = src.read(CHUNK) if cur else b""
                    last = not nxt
                    flag = b"L" if last else b"M"  # 마지막 조각 표시 (인증됨 → 잘라내기 위조 방지)
                    ct = self._a.encrypt(prefix + struct.pack(">I", i), cur, flag)
                    out.write(flag + struct.pack(">I", len(ct)) + ct)
                    total += len(cur)
                    if last:
                        break
                    cur, i = nxt, i + 1
            os.replace(tmp, dst_path)
        except BaseException:
            try:
                os.remove(tmp)
            except OSError:
                pass
            raise
        return total

    def decrypt_iter(self, path):
        with open(path, "rb") as f:
            if f.read(len(FILE_MAGIC)) != FILE_MAGIC:
                raise ValueError("암호화된 파일이 아닙니다")
            prefix = f.read(8)
            i = 0
            while True:
                head = f.read(5)
                if len(head) < 5 or head[:1] not in (b"L", b"M"):
                    raise ValueError("파일이 손상되었습니다")
                ct = f.read(struct.unpack(">I", head[1:])[0])
                yield self._a.decrypt(prefix + struct.pack(">I", i), ct, head[:1])
                if head[:1] == b"L":
                    return
                i += 1

    def decrypt_bytes(self, path) -> bytes:
        return b"".join(self.decrypt_iter(path))
