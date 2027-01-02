FROM alpine:3.21@sha256:bc21487101ae47172509130ee1092cc273a831968d64b617776d1f69c81e42ab

RUN apk add --no-cache samba samba-common-tools samba-client

COPY entrypoint.sh /usr/local/bin/zerobyte-smb-entrypoint
RUN chmod +x /usr/local/bin/zerobyte-smb-entrypoint

EXPOSE 445

ENTRYPOINT ["/usr/local/bin/zerobyte-smb-entrypoint"]
