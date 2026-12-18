# The root of the HyperFrames image: Alpine Linux with Node.js and the HyperFrames CLI, for arm64.
#
# tools/build-image.sh exports it as files (docker buildx --output type=tar) and makes the erofs image from them.
# The same file gives an OCI image for a cloud machine: docker buildx build --platform linux/arm64 apps/hyperframes
#
# Each version is fixed: the base by its digest, each Alpine package by its version, each npm package by the lock
# file. Alpine keeps only the newest build of a package, so a pin fails the build when Alpine replaces that build;
# then the pin gets the new version in a change of its own.
FROM alpine:3.25.1@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e

COPY package.json package-lock.json /opt/app/

# npm is for the install only. Source maps are not used at run time.
RUN apk add --no-cache nodejs=26.15.0-r1 npm=12.2.3-r0 \
 && cd /opt/app \
 && npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && ln -s /opt/app/node_modules/.bin/hyperframes /usr/local/bin/hyperframes \
 && hyperframes --version | tail -1 \
 && apk del npm \
 && find /opt/app/node_modules -name '*.map' -delete \
 && rm -rf /root/.npm /root/.cache /var/cache/apk/* /tmp/*
