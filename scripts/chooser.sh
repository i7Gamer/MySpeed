#!/usr/bin/env bash
# This menu is informational; neither root privileges nor network access are needed.
printf '%s\n' 'MySpeed installation' '[1] Docker (recommended)' '[2] Linux binary or service'
read -r -p 'Enter your choice (1/2): ' choice || exit 1
case "$choice" in
    1) echo 'Use the Docker or Compose example in the README. Install Docker Engine and the Compose plugin through a trusted package repository first.' ;;
    2) echo 'Use the Linux binary instructions in the README. For a system service, verify install.sh and the matching binary digest before installation.' ;;
    *) echo 'Invalid choice.' >&2; exit 1 ;;
esac
