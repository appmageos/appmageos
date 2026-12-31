#!/usr/bin/env bash
# Answers the administrator password dialogs that a live script announces (test-app-script.sh, APPMAGE_LIVE_PASSWORD=1).
# Usage: live-password.sh <instance>   with the script's messages on stdin; they are passed on to stdout.
# The script writes "PASSWORD MAY BE GIVEN <action id>: <what for>" just before it opens a dialog. Only that dialog is
# answered, through `just instance auth-prompt --expect <action id>`: the real dialog on the screen, with the password the
# owner stored. No password passes through here. After one answer that did not work nothing more is answered: a wrong
# password is not tried again. What erases, encrypts, or changes the account or the mesh of the computer is never answered.
set -euo pipefail
instance="$1"
allowed=" settings.system "   # the one action behind "Unlock Settings"; the dialog lists it with the others it opens
stopped=""
while IFS= read -r line; do
  printf '%s\n' "$line"
  # Wallet's own question, only for an entry that test-wallet-live made itself.
  if [[ "$line" =~ ^WALLET\ PASSWORD\ MAY\ BE\ GIVEN:\ (Human\ Copy\ [0-9a-z]+)$ && -z "$stopped" ]]; then
    if just instance wallet-prompt --instance "$instance" --entry "${BASH_REMATCH[1]}" --wait 60 </dev/null >/dev/null 2>&1; then echo "ANSWERED: Wallet"
    else echo "NOT ANSWERED: wallet-prompt ended with $?"; stopped=1; fi
    continue
  fi
  [[ "$line" =~ ^PASSWORD\ MAY\ BE\ GIVEN\ ([a-z.-]+): ]] || continue
  action="${BASH_REMATCH[1]}"
  if [[ "$allowed" != *" $action "* ]]; then echo "NOT ANSWERED: $action is for a person"; continue; fi
  if [[ -n "$stopped" ]]; then echo "NOT ANSWERED: an earlier answer did not work"; continue; fi
  if just instance auth-prompt --instance "$instance" --expect "$action" --wait 40 </dev/null >/dev/null 2>&1; then echo "ANSWERED: $action"
  else code=$?; echo "NOT ANSWERED: auth-prompt ended with $code"; [[ "$code" -eq 3 ]] || stopped=1; fi
done
