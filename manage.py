"""
현장 메모 관리 도우미 (배치 파일에서 호출)
  python manage.py install     설치 + 바탕화면 아이콘 + 자동실행/방화벽 선택
  python manage.py start       백그라운드 실행 (창 없음) 후 브라우저 열기
  python manage.py stop        종료
  python manage.py autostart   Windows 시작 시 자동 실행 켜기/끄기
  python manage.py tailscale   Tailscale HTTPS 주소 만들기
"""
import json
import os
import subprocess
import sys
import time
import urllib.request
import webbrowser

BASE = os.path.dirname(os.path.abspath(__file__))
VENV = os.path.join(BASE, ".venv")
PY = os.path.join(VENV, "Scripts", "python.exe")
PYW = os.path.join(VENV, "Scripts", "pythonw.exe")
ICON = os.path.join(BASE, "static", "icon.ico")
APP = os.path.join(BASE, "app.py")
NAME = "현장 메모"

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass


def port():
    try:
        with open(os.path.join(BASE, "data", "config.json"), encoding="utf-8") as f:
            return int(json.load(f).get("port", 5000))
    except Exception:
        return 5000


def ask(q, default=True):
    s = input(f"{q} [{'Y/n' if default else 'y/N'}] ").strip().lstrip("﻿").strip().lower()
    return default if not s else s in ("y", "yes", "ㅛ", "예", "네")


def ps(cmd, check=False):
    return subprocess.run(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", cmd], check=check)


def shortcut(path, target, args, desc):
    def q(s):
        return s.replace("'", "''")
    ps(f"$s=(New-Object -ComObject WScript.Shell).CreateShortcut('{q(path)}');"
       f"$s.TargetPath='{q(target)}';$s.Arguments='{q(args)}';$s.WorkingDirectory='{q(BASE)}';"
       f"$s.IconLocation='{q(ICON)}';$s.Description='{q(desc)}';$s.Save()", check=True)


def special_folder(name):
    r = subprocess.run(["powershell", "-NoProfile", "-Command", f"[Environment]::GetFolderPath('{name}')"],
                       capture_output=True, text=True, encoding="utf-8")
    return r.stdout.strip()


def startup_lnk():
    return os.path.join(special_folder("Startup"), f"{NAME}.lnk")


def running():
    try:
        urllib.request.urlopen(f"http://127.0.0.1:{port()}/api/status", timeout=2)
        return True
    except Exception:
        return False


# ------------------------------------------------------------------
def install():
    print("=" * 56)
    print(f" {NAME} 설치")
    print("=" * 56)
    if not os.path.exists(PY):
        print("[1/4] 가상환경 만드는 중…")
        subprocess.run([sys.executable, "-m", "venv", VENV], check=True)
    print("[2/4] 필요한 프로그램(Flask 등) 설치 중… (1~2분)")
    subprocess.run([PY, "-m", "pip", "install", "-q", "--disable-pip-version-check", "-r",
                    os.path.join(BASE, "requirements.txt")], check=True)

    print("[3/4] 바탕화면 아이콘 만드는 중…")
    desk = os.path.join(special_folder("Desktop"), f"{NAME}.lnk")
    shortcut(desk, PYW, f'"{os.path.join(BASE, "manage.py")}" start', "현장 메모 실행")
    print("      →", desk)

    print("[4/4] 선택 설정")
    lnk = startup_lnk()
    if ask(" - PC를 켤 때 메모장을 자동으로 실행할까요? (휴대폰 접속에 필요)"):
        shortcut(lnk, PYW, f'"{APP}"', "현장 메모 자동 실행")
        print("   자동 실행: 켬")
    if ask(" - 같은 Wi-Fi의 휴대폰 접속을 허용할까요? (Windows 방화벽 허용, 관리자 확인창이 뜹니다)"):
        firewall(True)
    print()
    print("설치 완료! 바탕화면의 [현장 메모] 아이콘을 더블클릭하세요.")
    print("밖(LTE)에서 쓰려면 README의 'Tailscale 연결' 순서를 따르세요.")
    if ask("지금 실행할까요?"):
        start(page="/connect")


def firewall(on):
    p = port()
    name = "현장메모"
    if on:
        cmd = (f"netsh advfirewall firewall delete rule name={name} >$null; "
               f"netsh advfirewall firewall add rule name={name} dir=in action=allow protocol=TCP localport={p} profile=private")
    else:
        cmd = f"netsh advfirewall firewall delete rule name={name}"
    ps(f"Start-Process powershell -Verb RunAs -WindowStyle Hidden -Wait -ArgumentList '-NoProfile','-Command','{cmd}'")


def start(page="/"):
    if not running():
        flags = 0x00000008 | 0x00000200  # DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP
        subprocess.Popen([PYW if os.path.exists(PYW) else sys.executable, APP], cwd=BASE, creationflags=flags,
                         close_fds=True)
        for _ in range(40):
            time.sleep(0.25)
            if running():
                break
        else:
            print("실행에 실패했습니다. data\\server.log 를 확인하거나 '2_메모장실행(창보기).bat'으로 실행해 오류를 보세요.")
            return
    webbrowser.open(f"http://localhost:{port()}{page}")


def stop():
    p = port()
    r = subprocess.run(["powershell", "-NoProfile", "-Command",
                        f"$c=Get-NetTCPConnection -LocalPort {p} -State Listen -ErrorAction SilentlyContinue;"
                        f"if($c){{$c | ForEach-Object {{ Stop-Process -Id $_.OwningProcess -Force }}; 'stopped'}} "
                        f"else {{'none'}}"], capture_output=True, text=True)
    out = r.stdout.strip()
    if out == "none":
        print("메모장이 실행 중이 아닙니다.")
    elif out == "stopped":
        print("메모장을 종료했습니다.")
    else:
        print("종료하지 못했습니다.", r.stderr.strip())


def autostart():
    lnk = startup_lnk()
    if os.path.exists(lnk):
        if ask("현재 자동 실행이 켜져 있습니다. 끌까요?"):
            os.remove(lnk)
            print("자동 실행: 끔")
    else:
        if ask("현재 자동 실행이 꺼져 있습니다. 켤까요?"):
            shortcut(lnk, PYW, f'"{APP}"', "현장 메모 자동 실행")
            print("자동 실행: 켬")


def tailscale():
    sys.path.insert(0, BASE)
    exe = None
    for c in ("tailscale", r"C:\Program Files\Tailscale\tailscale.exe"):
        try:
            subprocess.run([c, "version"], capture_output=True, check=True)
            exe = c
            break
        except Exception:
            pass
    if not exe:
        print("Tailscale이 설치되어 있지 않습니다.")
        print("1) https://tailscale.com/download/windows 에서 설치")
        print("2) 개인 구글 계정으로 로그인 → 이 파일을 다시 실행")
        if ask("설치 페이지를 열까요?"):
            webbrowser.open("https://tailscale.com/download/windows")
        return
    st = json.loads(subprocess.run([exe, "status", "--json"], capture_output=True, text=True,
                                   encoding="utf-8").stdout or "{}")
    if st.get("BackendState") != "Running":
        print("Tailscale에 로그인되어 있지 않습니다. 작업표시줄의 Tailscale 아이콘 → Log in 후 다시 실행하세요.")
        return
    dns = (st.get("Self") or {}).get("DNSName", "").rstrip(".")
    print(f"이 PC의 Tailscale 이름: {dns}")
    print("HTTPS 주소를 만드는 중입니다…")
    print("※ 처음이면 '활성화(enable)' 링크가 나옵니다. 링크를 브라우저로 열어 [Enable]을 누르면 계속 진행됩니다.")
    print("-" * 56)
    r = subprocess.run([exe, "serve", "--bg", f"http://127.0.0.1:{port()}"])
    print("-" * 56)
    if r.returncode == 0:
        print(f"완료! 휴대폰(Tailscale 켜짐)에서 접속할 주소:\n\n   https://{dns}\n")
        print("이 주소는 PC를 껐다 켜도 유지됩니다.")
    else:
        print("설정하지 못했습니다. 위 메시지를 확인하세요.")


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "start"
    {"install": install, "start": start, "stop": stop, "autostart": autostart, "tailscale": tailscale,
     "firewall-on": lambda: firewall(True), "firewall-off": lambda: firewall(False)}.get(cmd, start)()
    if cmd != "start" and sys.stdin and sys.stdin.isatty():
        input("\n엔터를 누르면 창이 닫힙니다…")
