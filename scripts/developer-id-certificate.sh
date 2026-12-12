#!/usr/bin/env bash
# The release's step "Developer ID certificate" (.github/workflows/release.yml): opens the
# Developer ID certificate before electron-builder does, so that a run says why it cannot sign, and
# seals it again for macOS. `security import` refuses a .p12 sealed the OpenSSL 3 way (AES-256,
# SHA-256) with the same words as a wrong password, so the certificate is sealed again the legacy
# way under a password of this run. scripts/developer-id-certificate.test.ts tries every case.
#
# Usage: developer-id-certificate.sh <OpenSSL 3> <folder>
# Reads CSC_LINK (the .p12 in base64), CSC_KEY_PASSWORD and APPLE_TEAM_ID. On success the folder
# holds only developer-id.p12 and developer-id.pass besides what it held; on failure neither.
set -euo pipefail

openssl="$1"
out="$2"
# A certificate that expires this soon still signs, with a warning to renew it.
RENEW_WITHIN_DAYS=30

"$openssl" version | grep -q '^OpenSSL 3' || { echo "no OpenSSL 3 at $openssl"; exit 1; }
for name in CSC_LINK CSC_KEY_PASSWORD APPLE_TEAM_ID; do
  [[ -n "${!name:-}" ]] || { echo "::error::$name is empty: the Environment lacks the Developer ID"; exit 1; }
done
umask 077
given="$out/given.p12"
pem="$out/given.pem"
certificate="$out/given.crt"
trap 'rm -f "$given" "$pem" "$certificate"' EXIT
printf '%s' "$CSC_LINK" | tr -d ' \r\n' | "$openssl" base64 -d -A > "$given"
[[ -s "$given" ]] || { echo "::error::CSC_LINK is not a .p12 in base64"; exit 1; }
opens() { "$openssl" pkcs12 -in "$given" -passin env:PASS -noout "$@" 2>/dev/null; }
export PASS="$CSC_KEY_PASSWORD"
legacy=()
if opens; then :; elif opens -legacy; then legacy=(-legacy); else
  PASS="$(printf '%s' "$CSC_KEY_PASSWORD" | tr -d '\r\n' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  if [[ "$PASS" != "$CSC_KEY_PASSWORD" ]] && { opens || opens -legacy; }; then
    echo "::error::CSC_KEY_PASSWORD opens the certificate only without its spaces or line ends: enter the password again without them"
  else
    echo "::error::CSC_KEY_PASSWORD does not open the certificate in CSC_LINK: export the .p12 again and enter its password, or check that both secrets belong to the same export"
  fi
  exit 1
fi
"$openssl" pkcs12 -in "$given" -passin env:PASS -nokeys -clcerts ${legacy[@]+"${legacy[@]}"} 2>/dev/null |
  "$openssl" x509 -out "$certificate"
subject="$("$openssl" x509 -in "$certificate" -noout -subject -nameopt multiline,utf8)"
grep -q 'Developer ID Application' <<<"$subject" ||
  { echo "::error::the certificate in CSC_LINK is not a Developer ID Application"; exit 1; }
grep -q "organizationalUnitName *= *$APPLE_TEAM_ID\$" <<<"$subject" ||
  { echo "::error::the certificate belongs to another team than APPLE_TEAM_ID"; exit 1; }
ends="$("$openssl" x509 -in "$certificate" -noout -enddate | cut -d= -f2)"
"$openssl" x509 -in "$certificate" -noout -checkend 0 >/dev/null ||
  { echo "::error::the Developer ID certificate expired on $ends: export a renewed one into CSC_LINK"; exit 1; }
"$openssl" x509 -in "$certificate" -noout -checkend $((RENEW_WITHIN_DAYS * 86400)) >/dev/null ||
  echo "::warning::the Developer ID certificate expires on $ends: renew it before then"
echo "Developer ID Application of team $APPLE_TEAM_ID, valid until $ends; the password opens it"
# The same key and certificate, sealed the way macOS imports, under a password of this run.
sealed_pass="$("$openssl" rand -hex 24)"
echo "::add-mask::$sealed_pass"
# pkcs12 -export reads its input twice, for the key and the certificate, so not a pipe.
"$openssl" pkcs12 -in "$given" -passin env:PASS -nodes ${legacy[@]+"${legacy[@]}"} > "$pem" 2>/dev/null
SEALED="$sealed_pass" "$openssl" pkcs12 -export -legacy -in "$pem" -passout env:SEALED \
  -out "$out/developer-id.p12"
printf '%s' "$sealed_pass" > "$out/developer-id.pass"
chmod 600 "$out/developer-id.p12" "$out/developer-id.pass"
