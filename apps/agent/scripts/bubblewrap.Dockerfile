FROM alpine:3.25@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc AS build
RUN apk add --no-cache build-base linux-headers meson libcap-dev libcap-static
WORKDIR /src
# Renovate tracks the release tag and the SHA-256 of its source archive together.
ARG BWRAP_TAG="v0.13.1"
ARG BWRAP_SHA256="0e85c8702248b8dd64144f594147553650cdd0e4c951690345faace79c217c4d"
ADD --checksum=sha256:${BWRAP_SHA256} https://github.com/containers/bubblewrap/releases/download/${BWRAP_TAG}/bubblewrap-${BWRAP_TAG#v}.tar.xz /bubblewrap.tar.xz
RUN tar -xJf /bubblewrap.tar.xz --strip-components=1 && \
    meson setup build --buildtype=release --prefer-static -Dc_link_args=-static \
      -Dtests=false -Dman=disabled -Dselinux=disabled -Dbash_completion=disabled -Dzsh_completion=disabled && \
    meson compile -C build bwrap && strip build/bwrap && \
    test "$(build/bwrap --version)" = "bubblewrap ${BWRAP_TAG#v}" && \
    readelf -l build/bwrap > /headers && ! grep -q INTERP /headers

FROM scratch
COPY --from=build /src/build/bwrap /bwrap
COPY --from=build /src/COPYING /COPYING
COPY --from=build /bubblewrap.tar.xz /zerobyte-agent-bubblewrap-source.tar.xz
