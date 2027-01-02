#!/bin/sh
# certbot runs this after a renewal: nginx reads a certificate only when it loads.
nginx -t -q && systemctl reload nginx
