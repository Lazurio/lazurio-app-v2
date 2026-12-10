#!/usr/bin/env bash
# Self-signed certificates for scripts/developer-id-certificate.test.ts, made at each run in the
# given folder and never a real identity: a Developer ID Application of the team ABCDE12345 sealed
# the OpenSSL 3 way and the legacy way, one of another team, one that is no Developer ID, one that
# expired and one that expires within days. Every .p12 opens with the password "fixture pass".
#
# Usage: developer-id-certificate.fixtures.sh <OpenSSL 3> <folder>
set -euo pipefail

openssl="$1"
cd "$2"
touch index.txt
echo 01 > serial
# `openssl ca` sets any validity, also one that already ended, which `req -x509 -days` cannot.
cat > ca.cnf <<'EOF'
[ca]
default_ca = fixture
[fixture]
dir = .
database = $dir/index.txt
new_certs_dir = $dir
serial = $dir/serial
default_md = sha256
policy = anything
unique_subject = no
# As Apple's: for signing code only, so macOS lists it under its codesigning policy.
x509_extensions = codesigning
[codesigning]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
[anything]
commonName = supplied
organizationalUnitName = optional
organizationName = optional
EOF

# certificate <name> <common name> <team> <validity options…>
certificate() {
  local name=$1 common=$2 team=$3
  shift 3
  "$openssl" req -new -newkey rsa:2048 -nodes \
    -keyout "$name.key" -out "$name.csr" -subj "/CN=$common/OU=$team/O=Fixture" 2>/dev/null
  "$openssl" ca -batch -selfsign -config ca.cnf -keyfile "$name.key" -in "$name.csr" \
    -out "$name.crt" "$@" 2>/dev/null
}

seal() {
  local name=$1 into=$2
  shift 2
  PASS="fixture pass" "$openssl" pkcs12 -export -inkey "$name.key" -in "$name.crt" \
    -passout env:PASS -out "$into.p12" "$@"
}

DEVELOPER_ID="Developer ID Application: Fixture (ABCDE12345)"
certificate valid "$DEVELOPER_ID" ABCDE12345 -days 365
seal valid modern
seal valid legacy -legacy
certificate other "Developer ID Application: Other (ZYXWV98765)" ZYXWV98765 -days 365
seal other other-team
certificate installer "Developer ID Installer: Fixture (ABCDE12345)" ABCDE12345 -days 365
seal installer not-developer-id
certificate expired "$DEVELOPER_ID" ABCDE12345 -startdate 20200101000000Z -enddate 20200102000000Z
seal expired expired
certificate expiring "$DEVELOPER_ID" ABCDE12345 -days 10
seal expiring expiring
