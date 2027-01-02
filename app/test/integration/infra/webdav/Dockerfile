FROM alpine:3.21@sha256:bc21487101ae47172509130ee1092cc273a831968d64b617776d1f69c81e42ab

RUN apk add --no-cache apache2 apache2-utils apache2-webdav curl

COPY entrypoint.sh /usr/local/bin/zerobyte-webdav-entrypoint
RUN chmod +x /usr/local/bin/zerobyte-webdav-entrypoint

EXPOSE 80

ENTRYPOINT ["/usr/local/bin/zerobyte-webdav-entrypoint"]
