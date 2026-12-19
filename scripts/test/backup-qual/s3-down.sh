#!/bin/bash
# Removes everything bk03-s3-up.sh made: containers, pod, trust anchor, data, images.
W=/var/lib/bk03-s3
podman pod rm -f bk03-s3 >/dev/null 2>&1
[ -f $W/certs/ca.crt ] && trust anchor --remove $W/certs/ca.crt 2>/dev/null
rm -rf $W
podman rmi -f docker.io/dxflrs/garage@sha256:4c9b34c113e61358466e83fd6e7d66e6d18657ede14b776eb78a93ee8da7cf6a docker.io/library/nginx@sha256:5616878291a2eed594aee8db4dade5878cf7edcb475e59193904b198d9b830de >/dev/null 2>&1
trust list --filter=ca-anchors 2>/dev/null | grep -c "bk03 throwaway" || true
podman pod exists bk03-s3 && echo "pod still present" || echo "s3 removed"
