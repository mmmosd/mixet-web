# mixet 4.41.0 업데이트 (Ubuntu 사용자별 systemd)

이번 업데이트는 데스크톱 사이드바에 PC 믹셋과 곡을 탐색하는 `내 PC` 화면을 추가합니다. 자동 배포는 [운영 가이드](ops/README.md)를 참고하세요. ZIP으로 직접 업데이트하는 경우 기존 `data/`, `.env`, 사용자별 systemd 서비스와 NVM·FFmpeg·yt-dlp 설치를 사용합니다.

## 1. Windows PowerShell에서 ZIP 전송

```powershell
scp .\audio-cloud-v4.41.0.zip 사용자@서버주소:~/
```

## 2. Ubuntu에서 데이터와 앱 백업

```bash
cd "$HOME"
umask 077
BACKUP="$HOME/audio-cloud-backup-v4341-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$BACKUP"
cp -a audio-cloud/server.js audio-cloud/audio-analysis.js audio-cloud/public audio-cloud/package.json audio-cloud/README.md audio-cloud/UPDATE-UBUNTU-USER.md "$BACKUP/"
for f in waveform.js mix-render.js grid-analysis.js dj-export.js analysis-worker.js; do [ ! -f "audio-cloud/$f" ] || cp -a "audio-cloud/$f" "$BACKUP/"; done
[ ! -f audio-cloud/.env.example ] || cp -a audio-cloud/.env.example "$BACKUP/"
[ ! -f audio-cloud/.env ] || cp -a audio-cloud/.env "$BACKUP/"
[ ! -d audio-cloud/data ] || cp -a audio-cloud/data "$BACKUP/"
echo "백업 위치: $BACKUP"
```

## 3. 업데이트 파일 적용 및 검사

```bash
cd "$HOME"
unzip -o audio-cloud-v4.41.0.zip -d "$HOME"
cd "$HOME/audio-cloud"
# npm ci --omit=dev  # package-lock.json의 의존성이 바뀐 경우 실행
npm run check
```

## 4. 접속 비밀번호 확인

기존 `.env`에 `APP_PASSWORD`가 있으면 그 값을 사용합니다. 없다면 첫 실행 시 `data/auth-secret`에 임의 비밀번호가 생성되고 서비스 로그에 한 번 출력됩니다. 비밀번호를 직접 지정하려면 `.env`에 다음 항목을 추가하고 서비스 실행 사용자가 읽을 수 있게 권한을 유지하세요.

```dotenv
APP_PASSWORD=충분히_길고_추측하기_어려운_비밀번호
```

자동 생성된 비밀번호 확인:

```bash
journalctl --user -u audio-cloud -n 80 --no-pager
```

## 5. 사용자 서비스 재시작

SSH 접속을 종료한 뒤에도 사용자 서비스가 계속 실행되도록 계정에 linger를 설정합니다. 호스트 정책에서 이 작업을 제한하는 경우 관리자 권한이 필요합니다.

```bash
loginctl enable-linger "$(id -un)"
loginctl show-user "$(id -u)" -p Linger
systemctl --user daemon-reload
systemctl --user reset-failed audio-cloud
systemctl --user enable audio-cloud
systemctl --user restart audio-cloud
systemctl --user status audio-cloud --no-pager
curl http://127.0.0.1:3000/healthz
```

브라우저에서 `http://서버주소:3000`을 열고 `Ctrl + F5`로 새로고침합니다.

## 첫 실행 후

업데이트 후 첫 실행 때 기존 곡의 BPM·키를 새 알고리즘으로 다시 분석합니다(직접 수정한 BPM은 유지). 이전 버전의 실패 항목은 믹셋 목록 아래 `다운로드 실패` 영역으로 옮겨집니다. 진행 중인 곡은 키 칸에 `…`으로 표시됩니다. 브라우저에서 `Ctrl + F5`로 한 번 새로고침하세요. 이후 업데이트부터는 파일 버전이 주소에 붙어 자동으로 새 파일을 받습니다.

MP3, WAV, FLAC, M4A, AAC, OGG 등 브라우저가 지원하는 코덱은 바로 재생됩니다. WMA, APE 등 일부 형식은 사용 중인 브라우저가 디코딩하지 못할 수 있습니다. 이때는 MP3로 변환한 파일을 업로드해 재생해 주세요.

## 보존되는 항목

- `~/audio-cloud/data/`: 기존 음원, 믹셋, 데이터베이스 및 자동 생성 접속 비밀번호
- `~/audio-cloud/.env`: 기존 사용자 설정
- `~/.config/systemd/user/audio-cloud.service`: 사용자 전용 서비스
- 기존 Node.js, FFmpeg, yt-dlp 실행 환경

문제가 생기면 서비스를 중지한 뒤 백업 폴더의 `server.js`, `public/`, `package.json`, `README.md`를 기존 프로젝트에 복사해 복구할 수 있습니다. `data/`와 `.env`는 삭제하거나 새 파일로 덮어쓰지 마세요.

## 6. SFTP로 빠르게 올리기 (4.13)

서버의 SSH가 그대로 SFTP를 제공하므로 따로 설치할 것은 없습니다. FileZilla·WinSCP·Cyberduck에서 다음으로 접속합니다.

- 프로토콜: SFTP, 호스트와 사용자: 기존 SSH 접속 정보, 포트: 22(기본값)
- 올릴 위치: `~/audio-cloud/data/inbox/믹셋이름/` (믹셋이 없으면 새로 만들어짐). `inbox`에 바로 올리면 `SFTP 업로드` 믹셋으로 들어갑니다.

명령줄 예시:

```powershell
scp -r .\새앨범 사용자@서버주소:~/audio-cloud/data/inbox/
```

파일 크기가 10초 넘게 변하지 않으면 가져오고, 가져온 원본은 지웁니다.
