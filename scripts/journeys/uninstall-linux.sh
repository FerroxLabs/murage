#!/bin/bash
# uninstall-linux.sh <murage .deb> <evidence dir>: installs the package, runs it once as an ordinary user, removes it the way an owner does.
# ONLY inside a throw-away container as root: it installs and removes a system package. Prints "JOURNEY uninstall PASS|FAIL".
set -u
DEB=${1:?}; EV=${2:?}; mkdir -p "$EV"; bad=()
[ "$(id -u)" = 0 ] && [ -f /.dockerenv ] || { echo "JOURNEY uninstall NOT-RUN only as root inside a container"; exit 2; }
[ ! -e /opt/Murage ] || { echo "JOURNEY uninstall NOT-RUN /opt/Murage is already here"; exit 2; }
snap() { find /usr /etc /opt /var/lib/dpkg/alternatives -xdev \( -type f -o -type l \) ! -path '/etc/ld.so.cache' ! -name '*.cache' 2>/dev/null | sort > "$EV/files-$1.txt"; }
useradd -m owner 2>/dev/null; snap before
dpkg -i --force-depends "$DEB" > "$EV/install.log" 2>&1 || bad+=("the package does not install")
[ -x /opt/Murage/murage ] && command -v murage > /dev/null || bad+=("no murage command after the install")
(Xvfb :9 -screen 0 1440x900x24 > /dev/null 2>&1 &); sleep 1
su owner -c 'DISPLAY=:9 murage --no-sandbox > ~/app.log 2>&1 & echo $! > ~/app.pid; for i in $(seq 60); do sleep 1; [ -f ~/.murage/messages.db ] && break; done; sleep 5'
D=/home/owner/.murage; [ -f $D/messages.db ] || bad+=("the installed app made no data folder")
echo "a line the owner wrote" > $D/keep-me.txt; kill -TERM "$(cat /home/owner/app.pid)" 2>/dev/null; for i in $(seq 40); do pgrep -u owner -f '^/opt/Murage/' > /dev/null || break; sleep 1; done
pgrep -u owner -af '^/opt/Murage/' > "$EV/still-running.txt" && bad+=("something of Murage still runs after quitting: see still-running.txt")
(cd $D && find . -type f | sort | xargs -d '\n' sha256sum) > "$EV/data-before.txt"
dpkg --remove "$(dpkg-deb -f "$DEB" Package)" > "$EV/remove.log" 2>&1 || bad+=("the package does not go away")
snap after; comm -13 "$EV/files-before.txt" "$EV/files-after.txt" | grep -v '^/var/lib/dpkg/' > "$EV/left-behind.txt"
[ ! -s "$EV/left-behind.txt" ] || bad+=("$(wc -l < "$EV/left-behind.txt") files stay in the system, first: $(head -1 "$EV/left-behind.txt")")
[ ! -L "$(command -v murage 2>/dev/null || echo /none)" ] || bad+=("the murage command is still there")
(cd $D && find . -type f | sort | xargs -d '\n' sha256sum) > "$EV/data-after.txt"; cmp -s "$EV/data-before.txt" "$EV/data-after.txt" || bad+=("the owner's data changed when the program was removed")
if [ ${#bad[@]} = 0 ]; then echo "JOURNEY uninstall PASS ($(wc -l < "$EV/data-after.txt") data files kept)"; else printf 'JOURNEY uninstall FAIL %s\n' "$(IFS=';'; echo "${bad[*]}")"; exit 1; fi
