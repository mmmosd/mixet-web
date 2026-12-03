# mixet-web 자동 배포

`main`에 푸시하면 [Web CI and deployment](../.github/workflows/web-ci.yml)가 의존성을 설치하고 서버 기동과 기본 응답을 검사합니다. 운영 서버의 사용자 타이머는 1분마다 `main`을 확인합니다. 최신 커밋의 푸시 워크플로가 성공했을 때 해당 커밋의 소스를 내려받아 배포합니다. PR 검사와 운영 서버의 접속 정보는 분리됩니다.

배포 스크립트는 의존성을 준비한 뒤 현재 릴리스 링크를 전환하고 사용자 서비스 `audio-cloud.service`를 재시작합니다. 새 프로세스가 해당 릴리스에서 실행되며 `/healthz`에 응답해야 배포가 완료됩니다. 기동에 실패하면 이전 릴리스를 복구합니다. `~/audio-cloud/.env`와 `~/audio-cloud/data`는 기존 경로를 사용합니다.

## 기존 Ubuntu 사용자 서비스에 연결

기존 `~/audio-cloud`와 사용자 서비스가 정상 실행 중인 서버에서 이 저장소를 복제하고 루트에서 실행합니다. 현재 서비스의 Node.js 22 실행 경로를 확인한 뒤 `node_bin_dir`과 실제로 응답하는 `health_url`을 설정합니다.

```bash
node_bin_dir="$(dirname "$(command -v node)")"
health_url=http://127.0.0.1:3000
root="$HOME/.local/share/mixet-deploy"
units="$HOME/.config/systemd/user"
install -d -m 700 "$root" "$units/audio-cloud.service.d"
install -m 700 ops/deploy.sh "$root/deploy.sh"
install -m 644 ops/mixet-deploy.{service,timer} "$units/"
if [ ! -L "$root/current" ]; then ln -s "$HOME/audio-cloud" "$root/current"; fi
if [ ! -L "$root/verified" ]; then ln -s "$(readlink -f "$root/current")" "$root/verified"; fi

umask 077
cat > "$root/deploy.env" <<EOF
PATH=$node_bin_dir:/usr/local/bin:/usr/bin:/bin
MIXET_HEALTH_URL=$health_url
EOF
cat > "$units/audio-cloud.service.d/20-mixet-deploy.conf" <<EOF
[Service]
WorkingDirectory=$root/current
ExecStart=
ExecStart=$node_bin_dir/node $root/current/server.js
EOF

systemctl --user daemon-reload
systemctl --user enable --now mixet-deploy.timer
systemctl --user start mixet-deploy.service
```

`systemctl --user list-timers mixet-deploy.timer`와 `journalctl --user -u mixet-deploy.service -n 40`으로 일정과 배포 결과를 확인합니다. 같은 커밋에 대해 자동 복구가 발생했다면 원인을 고친 뒤 `~/.local/share/mixet-deploy/failed-revision`을 지우고 배포 서비스를 다시 실행합니다. 배포 스크립트와 타이머 자체를 수정할 경우 서버의 설치본에도 반영합니다.
