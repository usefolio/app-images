#!/bin/sh
# The install steps of the HyperFrames image. They run as root inside the new root, on a plain Alpine base.
# The build copies package.json and package-lock.json of this folder to /opt/app before it runs this file.
set -eu

apk add --no-cache nodejs npm

cd /opt/app
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
ln -s /opt/app/node_modules/.bin/hyperframes /usr/local/bin/hyperframes
hyperframes --version | tail -1

# npm is for the install only. Source maps are not used at run time.
apk del npm
find /opt/app/node_modules -name '*.map' -delete
rm -rf /root/.npm /root/.cache
