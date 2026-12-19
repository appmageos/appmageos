#!/bin/bash
# TASK-886 backup qualification (just backup-qual): a throwaway S3 endpoint (Garage behind an nginx TLS proxy, both
# pinned by digest) on https://127.0.0.1:39000 only. Idempotent; bk03-s3-down.sh removes it all.
set -euo pipefail
W=/var/lib/bk03-s3
GARAGE=docker.io/dxflrs/garage@sha256:4c9b34c113e61358466e83fd6e7d66e6d18657ede14b776eb78a93ee8da7cf6a   # v2.1.0
NGINX=docker.io/library/nginx@sha256:5616878291a2eed594aee8db4dade5878cf7edcb475e59193904b198d9b830de    # 1.29-alpine
umask 077
mkdir -p $W/certs $W/garage/meta $W/garage/data $W/conf
if [ ! -f $W/certs/server.crt ]; then
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3 -subj "/CN=bk03 throwaway CA" \
    -keyout $W/certs/ca.key -out $W/certs/ca.crt 2>/dev/null
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj "/CN=127.0.0.1" -keyout $W/certs/server.key -out $W/certs/server.csr 2>/dev/null
  printf 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' > $W/certs/ext.cnf
  openssl x509 -req -in $W/certs/server.csr -CA $W/certs/ca.crt -CAkey $W/certs/ca.key -CAcreateserial -days 3 \
    -extfile $W/certs/ext.cnf -out $W/certs/server.crt 2>/dev/null
  rm -f $W/certs/ca.key
fi
chmod 0644 $W/certs/server.crt $W/certs/ca.crt; chmod 0600 $W/certs/server.key
if [ ! -f $W/conf/garage.toml ]; then
  cat > $W/conf/garage.toml <<CONF
metadata_dir = "/var/lib/garage/meta"
data_dir = "/var/lib/garage/data"
db_engine = "sqlite"
replication_factor = 1
rpc_bind_addr = "127.0.0.1:3901"
rpc_public_addr = "127.0.0.1:3901"
rpc_secret = "$(openssl rand -hex 32)"
[s3_api]
s3_region = "garage"
api_bind_addr = "127.0.0.1:3900"
root_domain = ".s3.bk03.invalid"
CONF
fi
cat > $W/conf/nginx.conf <<'CONF'
events {}
http {
  server {
    listen 39443 ssl;
    ssl_certificate /certs/server.crt;
    ssl_certificate_key /certs/server.key;
    client_max_body_size 0;
    proxy_request_buffering off;
    proxy_buffering off;
    location / { proxy_pass http://127.0.0.1:3900; proxy_set_header Host $http_host; }
  }
}
CONF
podman pull -q $GARAGE >/dev/null; podman pull -q $NGINX >/dev/null
podman pod exists bk03-s3 || podman pod create --name bk03-s3 -p 127.0.0.1:39000:39443 >/dev/null
podman container exists bk03-garage || podman run -d --pod bk03-s3 --name bk03-garage \
  -v $W/conf/garage.toml:/etc/garage.toml:ro -v $W/garage/meta:/var/lib/garage/meta -v $W/garage/data:/var/lib/garage/data $GARAGE >/dev/null
podman container exists bk03-proxy || podman run -d --pod bk03-s3 --name bk03-proxy \
  -v $W/conf/nginx.conf:/etc/nginx/nginx.conf:ro -v $W/certs:/certs:ro $NGINX >/dev/null
sleep 3
g() { podman exec bk03-garage /garage "$@"; }
if ! g bucket info bk03 >/dev/null 2>&1; then
  node=$(g node id -q | cut -d@ -f1)
  g layout assign -z dc1 -c 2G "$node" >/dev/null
  g layout apply --version 1 >/dev/null
  g bucket create bk03 >/dev/null
  out=$(g key create bk03-key)
  g bucket allow --read --write --owner bk03 --key bk03-key >/dev/null
  python3 - "$out" > $W/creds.json <<'PY'
import json, re, sys
text = sys.argv[1]
print(json.dumps({"accessKeyId": re.search(r"Key ID:\s+(\S+)", text).group(1), "secretAccessKey": re.search(r"Secret key:\s+(\S+)", text).group(1)}))
PY
  chmod 0600 $W/creds.json
fi
# Trust the throwaway CA system-wide only while the test runs (rclone and restic are Go: system roots).
trust anchor --store $W/certs/ca.crt 2>/dev/null || true
code=$(curl -s -o /dev/null -w '%{http_code}' https://127.0.0.1:39000/ || true)
echo "s3 endpoint https://127.0.0.1:39000 answered HTTP $code (403/404 = up, TLS trusted)"
