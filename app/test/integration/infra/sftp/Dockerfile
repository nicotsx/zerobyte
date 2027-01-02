FROM alpine:3.21@sha256:bc21487101ae47172509130ee1092cc273a831968d64b617776d1f69c81e42ab

RUN apk add --no-cache openssh-client openssh-server

COPY entrypoint.sh /usr/local/bin/zerobyte-sftp-entrypoint
RUN chmod +x /usr/local/bin/zerobyte-sftp-entrypoint

EXPOSE 22

ENTRYPOINT ["/usr/local/bin/zerobyte-sftp-entrypoint"]
