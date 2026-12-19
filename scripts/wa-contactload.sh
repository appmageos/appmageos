#!/bin/bash
# Kill the contacts app, then reopen it and sample the session-server main
# thread CPU every 1s for 25s to see how long the first-load blocks.
P=$(pgrep -f 'session/main.js --unix=/run/appmage/sessions/1000' | head -1)
HZ=$(getconf CLK_TCK)
# close any open contacts window via the desktop shell, then relaunch
machinectl shell --uid=1000 .host /usr/bin/bash -c 'pkill -f "overlay=OsContactsApp" 2>/dev/null; true' 2>/dev/null
sleep 2
echo "relaunching Contacts..."
machinectl shell --uid=1000 .host /usr/bin/bash -lc '
bun -e "
const net=require(\"net\");
const s=net.connect(\"/run/appmage/sessions/1000/transport.sock\",()=>{
  s.write(JSON.stringify({type:\"call\",rpc:\"DesktopAppRegistryRpc.launchApp\",params:{id:\"org.appmage.Contacts\",startupIntent:\"new\"}})+\"\n\");
});
s.on(\"data\",d=>{console.log(String(d).slice(0,120));process.exit(0)});
setTimeout(()=>process.exit(0),3000);
" 2>/dev/null' 2>/dev/null
prev=$(awk '{print $14+$15}' /proc/$P/stat)
for i in $(seq 1 25); do
  sleep 1
  cur=$(awk '{print $14+$15}' /proc/$P/stat)
  pct=$(( (cur-prev)*100/HZ ))
  prev=$cur
  f=""; [ "$pct" -ge 85 ] && f="  <<< BLOCKED"
  echo "$(date +%H:%M:%S)  ${pct}%${f}"
done
