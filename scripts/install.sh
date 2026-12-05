#!/usr/bin/env bash

GREEN='\033[0;32m'
BLUE='\033[1;34m'
YELLOW='\033[1;33m'
RED='\033[1;31m'
NORMAL='\033[0;39m'
PURPLE='\033[0;35m'

INSTALLATION_PATH="/opt/myspeed"

# Named once, up here, because the installation root is judged against the
# service account long before the account itself is created further down.
SERVICE_USER="myspeed"
ROOT_USER="root"

# Off unless the operator asks, because it switches off the one check standing
# between a stripped or unreachable SHA256SUMS and a root-run binary nobody
# verified. Named once so the parser, the help text and the refusals agree.
ALLOW_UNVERIFIED_FLAG="--allow-unverified"
ALLOW_UNVERIFIED=false
BINARY_SHA256=""

usage() {
  echo -e "$NORMAL Usage: install.sh [-d /path/to/installation] [--binary-sha256 HEX | $ALLOW_UNVERIFIED_FLAG]"
  echo -e "$NORMAL   -d          installation directory (default: /opt/myspeed)"
  echo -e "$NORMAL   --binary-sha256 HEX  also require this independently obtained SHA-256 of the selected binary."
  echo -e "$NORMAL   $ALLOW_UNVERIFIED_FLAG  install even when the download cannot be checked against"
  echo -e "$NORMAL                    a SHA256SUMS (a release without one, or a host without a sha256 tool)."
  echo -e "$NORMAL                    A checksum that does not match is still refused."
  echo -e "$NORMAL   -h, --help  show this help without installing"
}

# Refuse malformed arguments before dependency checks or installation work.
# Keep getopts' attached -d/path spelling and last-directory-wins behavior.
while [ $# -gt 0 ]; do
  case "$1" in
    -d)
      if [ $# -lt 2 ] || [ -z "$2" ] || [ "${2#-}" != "$2" ]; then
        echo -e "$RED✗ Installation Error:$NORMAL -d needs a nonempty directory path."
        usage
        exit 1
      fi
      INSTALLATION_PATH="$2"
      shift
      ;;
    -d*)
      INSTALLATION_PATH="${1#-d}"
      if [ "${INSTALLATION_PATH#-}" != "$INSTALLATION_PATH" ]; then
        echo -e "$RED✗ Installation Error:$NORMAL -d needs a directory path, not another flag."
        usage
        exit 1
      fi
      ;;
    --binary-sha256)
      if ! [[ ${2:-} =~ ^[0-9A-Fa-f]{64}$ ]] || [ -n "$BINARY_SHA256" ]; then
        echo -e "$RED✗ Installation Error:$NORMAL --binary-sha256 needs one 64-digit hex digest."
        exit 1
      fi
      BINARY_SHA256="${2,,}"
      shift
      ;;
    "$ALLOW_UNVERIFIED_FLAG")
      ALLOW_UNVERIFIED=true
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      if [ $# -eq 0 ]; then break; fi
      echo -e "$RED✗ Installation Error:$NORMAL Unexpected positional argument: $1"
      usage
      exit 1
      ;;
    *)
      echo -e "$RED✗ Installation Error:$NORMAL Unknown argument: $1"
      usage
      exit 1
      ;;
  esac
  shift
done

if [ -n "$BINARY_SHA256" ] && [ "$ALLOW_UNVERIFIED" = true ]; then
    echo -e "$RED✗ Installation Error:$NORMAL --binary-sha256 cannot be combined with $ALLOW_UNVERIFIED_FLAG."
    exit 1
fi

# An empty -d is not a relative path, and must not be made into one. Called as
# `install.sh -d "$MYSPEED_DIR"` with the variable unset, this used to fail safe
# - the path stayed empty and `cd ""` ended the run. Resolved against the working
# directory it becomes a real, existing one, so the install proceeds into
# wherever the caller happened to be, chowns its data and bin subdirectories to
# the service account and writes that path into the unit. Run from the
# filesystem root that re-owns the system bin directory.
if [ -z "$INSTALLATION_PATH" ]; then
  echo -e "$RED✗ ABORTED"
  echo -e "$NORMAL The installation path given with -d is empty. Pass a directory, or omit -d for /opt/myspeed."
  exit 1
fi

# Made absolute before anything is written with it. systemd refuses a relative
# WorkingDirectory, so `-d myspeed` recorded a unit that could not start - and
# the same relative path is what sent the reachability walk climbing for ever.
case "$INSTALLATION_PATH" in
    /*) ;;
    *) INSTALLATION_PATH="$(pwd)/$INSTALLATION_PATH" ;;
esac

# ExecStart rejects these characters even after quoted-word decoding. A raw
# WorkingDirectory also loses trailing whitespace in the unit parser.
if command -v systemctl &> /dev/null; then
    case "$INSTALLATION_PATH" in
        *[[:cntrl:]]*|*\\*|*\"*|*\'*|*[[:space:]])
            echo -e "$RED✗ The installation path cannot be represented by systemd."
            echo -e "$NORMAL Use a path without quotes, backslashes, control characters or trailing whitespace."
            exit 1
            ;;
    esac
fi

if [ $EUID -ne 0 ]; then
  echo -e "$RED-$NORMAL-$RED-$NORMAL-$RED-$NORMAL-$RED-$NORMAL-$RED-$NORMAL-$RED-$NORMAL-$RED-$NORMAL-$RED-$NORMAL-$RED-$NORMAL-"
  echo -e "$RED✗ ABORTED"
  echo -e "$NORMAL The installation is currently running via a user without root privileges. However, this is required. Please log in with a Root Account to continue."
  echo -e "$RED-$NORMAL-$RED-$NORMAL-$RED-$NORMAL-$RED-$NORMAL-$RED-$NORMAL-$RED-$NORMAL-$RED-$NORMAL-$RED-$NORMAL-$RED-$NORMAL-"
  exit 1
fi

ARCH=$(uname -m)
case "$ARCH" in
    x86_64)
        # Bun 1.4.4 x64 default/baseline assets are compatibility aliases: both
        # target Nehalem/SSE4.2 and dispatch newer AVX instructions at runtime.
        # Keep the CPU-based name choice and both asset names for old URLs.
        if grep -qw avx2 /proc/cpuinfo 2>/dev/null; then
            BINARY_NAME="MySpeed-linux-x64"
            BINARY_FALLBACK="MySpeed-linux-x64-baseline"
        else
            BINARY_NAME="MySpeed-linux-x64-baseline"
            BINARY_FALLBACK="MySpeed-linux-x64"
            echo -e "$YELLOWℹ Info:$NORMAL CPU has no AVX2 — selecting the baseline Linux binary."
        fi
        ;;
    aarch64|arm64)
        BINARY_NAME="MySpeed-linux-arm64"
        BINARY_FALLBACK=""
        ;;
    *)
        echo -e "$RED✗ Unsupported architecture: $ARCH"
        echo -e "$NORMAL MySpeed only supports x64 and arm64 architectures."
        exit 1
        ;;
esac

# Whether the data path is something a database can live in - a directory, or a
# link to one. Asked here, with the other preconditions, and not down at the
# three arms that decide that directory's mode.
#
# Nothing this script can do repairs the shapes below: creating the target would
# invent a directory somewhere the operator's link points and this script cannot
# see, and removing the link would delete the only record of where their data was
# meant to live. So the answer is to stop - and stopping is only worth anything
# before the run has changed the machine.
#
# Down at the arms it was a precondition evaluated past the midpoint. By then
# `systemctl stop myspeed` has run and `mv -f "$DOWNLOAD_TMP" myspeed` has
# replaced the binary, so an upgrade whose target simply was not mounted yet - a
# NAS that comes up after the box does - was refused into a service deliberately
# stopped with nothing left to restart it. That is worse than the installer which
# had no refusal at all and at least came back up on the next boot. Root and the
# CPU's AVX2 are settled before that stop, and the two download failures below
# say "left untouched" because they run before the move; this one can now say it
# too.
#
# `[ ! -d ]` rather than `[ ! -e ]`, because -e follows the link. A target that
# is a regular file - a NAS export not up yet with a stale file left at the name,
# a path that was never a directory - answered "the target exists", collected the
# mild warning, and the install completed over a server whose first storage.db
# open fails ENOTDIR under Restart=always: the same boot-fatal shape, dispatched
# to the same wrong arm. -d is false for both and true only for the one that
# works, and the message says which of the two was found.
#
# And a link is not the only way that path fails to be a directory. A plain
# regular file sitting at it - the same stale NAS name, with nothing pointing at
# it - answered false to `-L`, so the question was never asked: the run stopped
# the service, replaced the binary, and died at the mkdir two hundred lines below
# on a path that was already taken. Deliberately stopped, nothing left to restart
# it, which is the outcome this block was hoisted up here to prevent.
#
# So `-L or -e` rather than `-L`. Neither alone: `-e` follows a link and answers
# false for the dangling one, and `[ ! -d ]` on its own is true of a fresh
# install with nothing at that path at all, which would refuse every first
# install on the grounds that it was a first install.
if { [ -L "$INSTALLATION_PATH/data" ] || [ -e "$INSTALLATION_PATH/data" ]; } && [ ! -d "$INSTALLATION_PATH/data" ]; then
    echo -e "$RED✗ ABORTED"

    # What the operator has to fix differs with which of the two it is, and so
    # does what can be said about it: readlink on something that is not a link
    # exits 1 with nothing on stdout, so the link's wording would name a target
    # that was never there.
    if [ -L "$INSTALLATION_PATH/data" ]; then
        DATA_LINK_TARGET=$(readlink "$INSTALLATION_PATH/data")

        if [ -e "$INSTALLATION_PATH/data" ]; then
            DATA_LINK_FAULT="is not a directory"
        else
            DATA_LINK_FAULT="does not exist"
        fi

        # A relative target is resolved against the directory the link itself
        # sits in, not against the working directory - so "a link to ../storage"
        # leaves the operator to work out which "..", and an absolute one needs
        # no note.
        case "$DATA_LINK_TARGET" in
            /*) DATA_LINK_WHERE="" ;;
            *) DATA_LINK_WHERE=", resolved against $INSTALLATION_PATH" ;;
        esac

        echo -e "$NORMAL $INSTALLATION_PATH/data is a link to $DATA_LINK_TARGET$DATA_LINK_WHERE, which $DATA_LINK_FAULT."
        echo -e "$NORMAL MySpeed cannot create its database there, so it would fail on every start."
        echo -e "$NORMAL Mount that directory, point the link at one that exists, or remove the link, and run this installer again."
    else
        echo -e "$NORMAL $INSTALLATION_PATH/data is not a directory."
        echo -e "$NORMAL MySpeed cannot create its database there, so it would fail on every start."
        echo -e "$NORMAL Move that file out of the way, or remove it, and run this installer again."
    fi

    echo -e "$NORMALℹ Nothing has been touched: the service was not stopped and no file was replaced."
    exit 1
fi

echo -e "$GREEN ---------$BLUE Automatic Installation$GREEN ---------"
echo -e "$BLUE MySpeed$YELLOW is now being installed."
echo -e "$YELLOW Version:$BLUE MySpeed Release"
echo -e "$YELLOW Architecture:$BLUE $ARCH ($BINARY_NAME)"
echo -e "$YELLOW Location:$BLUE $INSTALLATION_PATH"
echo -e "$GREEN Installation will start in 5 seconds..."
echo -e "$GREEN ----------------------------------------------"
sleep 5
clear

if [ -d "$INSTALLATION_PATH" ]; then
    clear
    echo -e "$YELLOW-$NORMAL-$YELLOW-$NORMAL-$YELLOW-$NORMAL-$YELLOW-$NORMAL-$YELLOW-$NORMAL-$YELLOW-$NORMAL-$YELLOW-$NORMAL-$YELLOW-$NORMAL-$YELLOW-$NORMAL-"
    echo -e ""
    echo -e "$YELLOW⚠ WARNING"
    echo -e "$NORMAL MySpeed is already installed on this system."
    echo -e ""
    echo -e "$GREENℹ Info:$NORMAL Latest update will be installed..."
    echo -e ""
    echo -e "$YELLOW-$NORMAL-$YELLOW-$NORMAL-$YELLOW-$NORMAL-$YELLOW-$NORMAL-$YELLOW-$NORMAL-$YELLOW-$NORMAL-$YELLOW-$NORMAL-$YELLOW-$NORMAL-$YELLOW-$NORMAL-"
    sleep 5
fi

clear
echo -e ""
echo -e "$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-"
echo -e ""
echo -e "$BLUE🔎 STATUS MESSAGE"
echo -e "$NORMAL Searching for updates for Linux system..."
echo -e ""
echo -e "$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-"
echo -e ""
# Only where there is an apt-get to call. This script targets Debian-shaped
# systems and says so by using apt-get at all; on anything else it used to
# stagger through "command not found" errors and succeed only if curl and wget
# happened to be preinstalled. What it owes those machines is an honest message
# instead of a broken half-install - check() below delivers it.
if command -v apt-get &> /dev/null
then
  apt-get update -y
else
  echo -e "$YELLOWℹ apt-get was not found - skipping the package update.$NORMAL Dependencies are checked next..."
fi

clear
echo -e "$GREENℹ Info:$NORMAL Installation is now being prepared. This may take a moment..."
sleep 3

function check() {
  clear
  echo -e "$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-"
  echo -e "$BLUE🔎 STATUS MESSAGE"
  echo -e "$NORMAL Checking if $1 is present..."
  echo -e "$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-$BLUE-$NORMAL-"
  echo -e ""
  if ! command -v "$1" &> /dev/null
  then
      if ! command -v apt-get &> /dev/null
      then
          echo -e "$RED✗ \"$1\" is required and apt-get is not available to install it."
          echo -e "$NORMALℹ Install \"$1\" with your distribution's package manager and run this installer again."
          exit 1
      fi
      echo -e "$YELLOWℹ \"$1\" is not installed.$NORMAL Installation will proceed..."
      sleep 2
      echo -e "$PURPLEℹ Installing..."
      apt-get install "$1" -y
  fi
}

check "wget"
check "curl"

clear

echo -e "$BLUE🔎 STATUS MESSAGE"
echo -e "$NORMAL Fetching latest release information..."
# Match the asset name exactly so MySpeed-linux-x64 does not also hit
# MySpeed-linux-x64-baseline.
RELEASE_JSON=$(curl -s --max-time 15 https://api.github.com/repos/i7Gamer/MySpeed/releases/latest)

# A rate limit, an outage, or no network answers with JSON holding no assets at
# all, which reads exactly like a release that happens not to carry the file
# being looked for. Everything below reports a missing asset as a fact - and on
# the requested asset it stops the install on that basis - so the two have to be
# told apart here, while the difference is still visible.
if ! echo "$RELEASE_JSON" | grep -q "browser_download_url"; then
    echo -e "$RED✗ Could not fetch release information"
    echo -e "$NORMAL The GitHub API did not answer with a release. This is usually a rate limit or no network."
    DETAIL=$(echo "$RELEASE_JSON" | grep -oE "\"message\":[[:space:]]*\"[^\"]*\"" | head -1 | cut -d '"' -f 4)
    [ -n "$DETAIL" ] && echo -e "$NORMAL GitHub said: $DETAIL"
    exit 1
fi

release_asset_url() {
    local name="$1"
    echo "$RELEASE_JSON" | grep -oE "\"browser_download_url\":[[:space:]]*\"[^\"]+/${name}\"" | head -1 | cut -d '"' -f 4
}

RELEASE_URL=$(release_asset_url "$BINARY_NAME")
if [ -z "$RELEASE_URL" ] && [ -n "$BINARY_FALLBACK" ]; then
    # Keep the fallback one-way: older releases may require AVX2 for the default
    # name. Bun 1.4.4-based builds unify the runtime floor, but a missing baseline
    # asset does not prove that the published default is one of those builds.
    if [ "$BINARY_FALLBACK" = "MySpeed-linux-x64" ]; then
        echo -e "$RED✗ ABORTED"
        echo -e "$NORMAL The requested x64 compatibility asset $BINARY_NAME is not among the latest release's assets."
        echo -e "$NORMAL $BINARY_FALLBACK was not substituted: older releases may require AVX2 for that name."
        echo -e "$NORMAL Wait for a release that includes the retained x64 asset names, or build one locally."
        exit 1
    fi

    echo -e "$YELLOWℹ Info:$NORMAL $BINARY_NAME not in latest release — trying $BINARY_FALLBACK."
    BINARY_NAME="$BINARY_FALLBACK"
    RELEASE_URL=$(release_asset_url "$BINARY_NAME")
fi

if [ -z "$RELEASE_URL" ]; then
    echo -e "$RED✗ Could not find release for $BINARY_NAME"
    exit 1
fi

echo -e "$GREEN✓ Found release:$NORMAL $RELEASE_URL"
sleep 2

clear
echo -e "$GREEN✓ Preparation completed:$NORMAL Installation of MySpeed will now commence..."
sleep 3

clear
if [ ! -d "$INSTALLATION_PATH" ]; then
    echo -e "$BLUEℹ Info: $NORMAL MySpeed will be installed under directory $INSTALLATION_PATH. Creating the folder now."
    sleep 2

    # Checked, because the chmod below runs whether or not this worked and there
    # is no `set -e`. `[ ! -d ]` is also true when the path is a regular file -
    # the case the `cd` check further down calls "a name already taken by a
    # file" - and mkdir then fails with EEXIST while the chmod succeeds, follows
    # a symlink, and leaves whatever is at that path world-readable and
    # executable. A typo in -d must not relax a file's mode as root on its way to
    # aborting.
    if ! mkdir -p "$INSTALLATION_PATH"; then
        echo -e "$RED✗ Could not create $INSTALLATION_PATH.$NORMAL Check that the parent directory is"
        echo -e "$NORMAL writable and that the path is not already taken by a file."
        exit 1
    fi

    # Stated rather than left to the umask, exactly as the binary's mode is
    # below - and for a consequence one step further out. reachable_by_service
    # walks this directory shortly and needs its other-execute bit; root on a
    # hardened host runs with 027 or 077, which is what the CIS profiles set, so
    # a fresh install created its own installation directory unreachable, failed
    # its own check, and registered the service as root. The account, and the
    # privilege separation around the CLIs the server downloads and spawns, were
    # then gone behind one line of fallback text scrolling past mid-install.
    #
    # Only where it is created. A directory that was already there is the
    # operator's, and its mode is theirs to have chosen.
    chmod 755 "$INSTALLATION_PATH"
fi

# An unwritable path, a read-only mount or a name already taken by a file all
# leave this failing - and unchecked, the binary was then written into whatever
# directory the caller happened to be in while the unit still pointed at
# $INSTALLATION_PATH.
if ! cd "$INSTALLATION_PATH"; then
    echo -e "$RED✗ Could not enter $INSTALLATION_PATH.$NORMAL Check that the path exists and is writable."
    exit 1
fi

# Take the installation root back from the service account before anything is
# written into it.
#
# An older installer handed $INSTALLATION_PATH to that account whole, and this
# one only ever re-owns `data` and `bin`, so an upgraded install can still have a
# root the account owns. Everything below writes into that directory as root: an
# account that owns it can plant a symlink where root is about to open a file,
# and `wget -O` and `chmod` then follow it to truncate or re-mode whatever it
# points at. The account has no need of the root - it writes `data` and `bin`
# only - so it is taken back, and the directory itself only: a recursive chown
# would reach `data` too, which the account does need.
#
# `find -user` rather than reading `ls -ld` or `stat`: `stat -c` is GNU-only and
# `ls` output has to be split on whitespace, whereas this needs nothing beyond
# the -maxdepth the reachability check below already relies on, and matches the
# owner exactly. Exactly, because a directory owned by anyone else was chosen by
# the operator and is not this script's to re-own. An account that does not exist
# yet makes find fail, which reads as "not owned" - correct, nobody can own the
# directory as an account that is not there.
#
# Asked of "path/." rather than of the path: find judges a symlink it is handed
# by the link, which root usually owns, while everything below writes through
# it into the directory behind. The trailing component makes the kernel resolve
# the link first, which needs no option that one find has and another lacks.
if [ -n "$(find "$INSTALLATION_PATH/." -maxdepth 0 -user "$SERVICE_USER" 2> /dev/null)" ]; then
    echo -e "$YELLOW⚠ Warning: $NORMAL $INSTALLATION_PATH was owned by $SERVICE_USER; giving it back to $ROOT_USER."
    if ! chown "$ROOT_USER" "$INSTALLATION_PATH"; then
        echo -e "$RED✗ Could not take $INSTALLATION_PATH back from $SERVICE_USER."
        echo -e "$NORMALℹ Any existing installation has been left untouched."
        exit 1
    fi
fi

clear
echo -e "$BLUEℹ Info: $NORMAL Downloading MySpeed binary. Please wait..."
sleep 2

# Downloaded beside the installed binary, never over it.
#
# `wget -O` opens and truncates its output file before the transfer starts, so
# pointing it at `myspeed` destroyed a working install the moment it ran. Nothing
# checked the result either, and there is no `set -e`, so a download that died
# mid-transfer - a dropped link, a proxy that blocks the CDN, a full disk - fell
# straight through to writing the service, restarting it, and printing
# "Installation completed" over a zero-byte executable in a Restart=always loop,
# exiting 0 so a pipeline read it as a successful upgrade.
#
# This is the same conclusion the AVX2 check above reaches: a permanent crash
# loop announced as a finished installation is worse than stopping.
#
# Named by mktemp, never by anything guessable such as this process's id: a name
# an unprivileged account can predict is a name it can plant a symlink under, and
# root's `wget -O` would follow it. It stays inside the installation directory
# because the final `mv` is only an atomic rename on the same filesystem, and
# the template carries the old prefix so a leftover is still recognisable.
DOWNLOAD_TMP=$(mktemp "$INSTALLATION_PATH/myspeed.download.XXXXXX") || {
    echo -e "$RED✗ Could not create a temporary file in $INSTALLATION_PATH."
    echo -e "$NORMALℹ Any existing installation has been left untouched."
    exit 1
}

if ! wget --timeout=30 -O "$DOWNLOAD_TMP" "$RELEASE_URL"; then
    rm -f "$DOWNLOAD_TMP"
    echo -e "$RED✗ Could not download MySpeed from $RELEASE_URL"
    echo -e "$NORMALℹ Any existing installation has been left untouched."
    exit 1
fi

# A 200 carrying an error page, or a transfer that ended at zero bytes, is not a
# binary - and making it executable below makes it look like one to systemd.
if [ ! -s "$DOWNLOAD_TMP" ]; then
    rm -f "$DOWNLOAD_TMP"
    echo -e "$RED✗ The download produced an empty file.$NORMAL The release may be incomplete."
    echo -e "$NORMALℹ Any existing installation has been left untouched."
    exit 1
fi

# What the release says this file should be.
#
# The download is about to be made executable, moved over the installed binary
# and run as root by a unit with Restart=always, and the only check it had to
# pass was that it was not empty - so the whole guarantee was TLS to two hosts,
# and somebody downloading the same file by hand had nothing to compare it
# against at all. The release publishes a SHA256SUMS over every asset it
# carries; this refuses a binary that does not match it.
#
# A download that cannot be checked at all - no SHA256SUMS on the release, or no
# sha256 tool on the host - is refused too. These used to warn and carry on, so
# anybody able to strip the asset from a release, or a host that simply lacked the
# tool, got an unverified binary installed as a root-run service behind one yellow
# line. Failing open is what made the check optional for exactly the attacker it
# is there for. An old release that predates SHA256SUMS, or a minimal host, is a
# real case, so the operator can say so with $ALLOW_UNVERIFIED_FLAG; that excuses
# only "could not be checked", never a list that omits the binary or a mismatch.
# Keep missing tooling distinct from a tool that ran and failed. Only the
# former may use the explicitly requested legacy opt-out.
HASH_TOOL_MISSING_STATUS=2
BINARY_PIN_MISMATCH_STATUS=3

sha256_of() {
    local output hash
    # Capture the hasher's exit status before parsing stdout. Feeding the file
    # on stdin also prevents the filename from changing the output format.
    if command -v sha256sum &> /dev/null; then
        output=$(sha256sum < "$1") || return 1
        hash="${output%%[[:space:]]*}"
    elif command -v shasum &> /dev/null; then
        output=$(shasum -a 256 < "$1") || return 1
        hash="${output%%[[:space:]]*}"
    elif command -v openssl &> /dev/null; then
        output=$(openssl dgst -sha256 < "$1") || return 1
        hash="${output##*[[:space:]]}"
    else
        return "$HASH_TOOL_MISSING_STATUS"
    fi
    [[ $hash =~ ^[0-9A-Fa-f]{64}$ ]] || return 1
    printf '%s\n' "${hash,,}"
}

# This optional digest comes from the operator, not the release being fetched.
# Keep the failure reasons distinct for diagnostics; none may bypass the pin.
matches_binary_pin() {
    local actual
    actual=$(sha256_of "$1") || return "$?"
    [ -n "$actual" ] && [ "$actual" = "$2" ] || return "$BINARY_PIN_MISMATCH_STATUS"
}

if [ -n "$BINARY_SHA256" ]; then
    PIN_STATUS=0
    matches_binary_pin "$DOWNLOAD_TMP" "$BINARY_SHA256" || PIN_STATUS=$?
    if [ "$PIN_STATUS" -ne 0 ]; then
        rm -f "$DOWNLOAD_TMP"
        case "$PIN_STATUS" in
            "$HASH_TOOL_MISSING_STATUS")
                echo -e "$RED✗ No supported SHA-256 utility found (looked for sha256sum, shasum and openssl)." >&2
                echo -e "$NORMALℹ Install one of them before using --binary-sha256." >&2 ;;
            "$BINARY_PIN_MISMATCH_STATUS")
                echo -e "$RED✗ The downloaded binary does not match the supplied --binary-sha256 digest." >&2
                echo -e "$NORMALℹ The latest release may have changed. Check the release and obtain an independently verified digest for the selected binary before retrying." >&2 ;;
            *)
                echo -e "$RED✗ SHA-256 tool failed to produce a valid digest for --binary-sha256." >&2 ;;
        esac
        exit 1
    fi
fi

CHECKSUM_URL=$(release_asset_url "SHA256SUMS")

if [ -z "$CHECKSUM_URL" ]; then
    if [ "$ALLOW_UNVERIFIED" != true ]; then
        rm -f "$DOWNLOAD_TMP"
        echo -e "$RED✗ This release publishes no SHA256SUMS, so the download cannot be verified."
        echo -e "$NORMALℹ Pass $ALLOW_UNVERIFIED_FLAG to install it anyway."
        echo -e "$NORMALℹ Any existing installation has been left untouched."
        exit 1
    fi
    echo -e "$YELLOW⚠ Warning:$NORMAL this release publishes no SHA256SUMS, so the download could not be verified."
else
    EXPECTED=$(curl -sf --max-time 15 -L "$CHECKSUM_URL" | grep -E "[[:space:]]${BINARY_NAME}$" | head -1 | cut -d ' ' -f 1)
    HASH_STATUS=0
    ACTUAL=$(sha256_of "$DOWNLOAD_TMP") || HASH_STATUS=$?

    if [ -z "$EXPECTED" ]; then
        rm -f "$DOWNLOAD_TMP"
        echo -e "$RED✗ The release's checksum list does not cover $BINARY_NAME."
        echo -e "$NORMALℹ Any existing installation has been left untouched."
        exit 1
    elif [ "$HASH_STATUS" -eq "$HASH_TOOL_MISSING_STATUS" ]; then
        if [ "$ALLOW_UNVERIFIED" != true ]; then
            rm -f "$DOWNLOAD_TMP"
            echo -e "$RED✗ No sha256 tool on this host (looked for sha256sum, shasum and openssl), so the download cannot be verified."
            echo -e "$NORMALℹ Install one of them, or pass $ALLOW_UNVERIFIED_FLAG to install it anyway."
            echo -e "$NORMALℹ Any existing installation has been left untouched."
            exit 1
        fi
        echo -e "$YELLOW⚠ Warning:$NORMAL no sha256 tool on this host, so the download could not be verified."
    elif [ "$HASH_STATUS" -ne 0 ]; then
        rm -f "$DOWNLOAD_TMP"
        echo -e "$RED✗ SHA-256 tool failed to produce a valid digest.$NORMAL" >&2
        exit 1
    elif [ "$EXPECTED" != "$ACTUAL" ]; then
        rm -f "$DOWNLOAD_TMP"
        echo -e "$RED✗ The download does not match the checksum this release published."
        echo -e "$NORMAL expected $EXPECTED"
        echo -e "$NORMAL received $ACTUAL"
        echo -e "$NORMALℹ Any existing installation has been left untouched."
        exit 1
    else
        echo -e "$GREEN✓ Checksum verified"
    fi
fi

# Stated rather than added to. `chmod +x` is masked by the umask - POSIX says so
# - and wget creates the file at 666 less that mask, so on a host where root runs
# with 077 this left the binary at 700. That did not matter while the whole
# installation was handed to the service account, because it then owned the
# binary; root keeps it now, so 700 is a binary the service can neither read nor
# execute, under a unit with Restart=always. The install directory is created
# under the same mask, so the usual way in is an upgrade: the directory is
# already there and traversable, nothing falls back to root, and only the new
# binary comes out unreadable.
if ! chmod 755 "$DOWNLOAD_TMP"; then
    rm -f "$DOWNLOAD_TMP"
    echo -e "$RED✗ Could not make the downloaded binary executable."
    exit 1
fi

# Preparation can fail without interrupting the working service. Stop only
# for the sibling rename, and restore its prior running state if that fails.
SERVICE_WAS_ACTIVE=false
PREVIOUS_BINARY=""
PREVIOUS_UNIT=""
SERVICE_FILE="/etc/systemd/system/myspeed.service"

# Unique names preserve recovery artifacts from earlier failed attempts.
# Refuse before stopping anything if the previous installation cannot be saved.
if [ -f myspeed ]; then
    PREVIOUS_BINARY=$(mktemp "$INSTALLATION_PATH/myspeed.previous.XXXXXX") || exit 1
    if ! cp -p myspeed "$PREVIOUS_BINARY"; then
        rm -f "$PREVIOUS_BINARY" "$DOWNLOAD_TMP"
        echo -e "$RED✗ Could not preserve the previous MySpeed binary."
        exit 1
    fi
fi
if [ -f "$SERVICE_FILE" ]; then
    PREVIOUS_UNIT=$(mktemp "$INSTALLATION_PATH/myspeed.service.previous.XXXXXX") || exit 1
    if ! cp -p "$SERVICE_FILE" "$PREVIOUS_UNIT"; then
        rm -f "$PREVIOUS_UNIT" "$DOWNLOAD_TMP"
        echo -e "$RED✗ Could not preserve the previous MySpeed service definition."
        exit 1
    fi
fi

recover_service() {
    if [ "$SERVICE_WAS_ACTIVE" = true ] && ! systemctl start myspeed; then
        echo -e "$RED✗ Could not restart the previous MySpeed service. See: journalctl -u myspeed -n 50 --no-pager"
    fi
}

# Only called before a restart could execute the new binary or its migrations.
recover_before_start() {
    if [ -n "$PREVIOUS_BINARY" ] && ! cp -p "$PREVIOUS_BINARY" myspeed; then
        echo -e "$RED✗ Could not restore the previous binary at $PREVIOUS_BINARY."
        return 1
    fi
    if [ -n "$PREVIOUS_UNIT" ]; then
        if ! cp -p "$PREVIOUS_UNIT" "$SERVICE_FILE"; then
            echo -e "$RED✗ Could not restore the previous service definition at $PREVIOUS_UNIT."
            return 1
        fi
    elif ! rm -f "$SERVICE_FILE"; then
        echo -e "$RED✗ Could not remove the incomplete MySpeed service definition."
        return 1
    fi
    if command -v systemctl &> /dev/null && ! systemctl daemon-reload; then
        echo -e "$RED✗ Could not reload the restored MySpeed service definition."
        return 1
    fi
    recover_service
}

if command -v systemctl &> /dev/null && systemctl --all --type service | grep -qE '(^|[[:space:]])myspeed\.service([[:space:]]|$)'; then
    if systemctl is-active --quiet myspeed; then SERVICE_WAS_ACTIVE=true; fi
    echo -e "$YELLOWℹ MySpeed Service is being stopped..."
    if ! systemctl stop myspeed; then
        echo -e "$RED✗ Could not stop MySpeed; the existing binary was not replaced."
        rm -f "$DOWNLOAD_TMP"
        recover_service
        exit 1
    fi
fi

if ! mv -f "$DOWNLOAD_TMP" myspeed; then
    echo -e "$RED✗ Could not replace the MySpeed binary."
    rm -f "$DOWNLOAD_TMP"
    recover_service
    exit 1
fi

clear
echo -e "$BLUE🔎 STATUS MESSAGE"
echo -e "$NORMAL Registering MySpeed as a background service..."
echo -e ""
echo -e ""
sleep 2

# The account the service runs as, which used to be root.
#
# Nothing MySpeed does needs a privilege: it listens on 5216, which is above the
# reserved range, and it writes its database and its logs inside its own
# installation directory. What it also does is download a third-party speedtest
# CLI at first boot and spawn it - so as root, a replaced upstream asset or any
# remote-code flaw in the server ran with full access to the host. The Docker
# path for the same code already drops to an unprivileged user.
#
# The home directory is the installation path rather than nothing, and it is not
# load-bearing: the account needs no writable home, because the Ookla CLI is
# spawned with --accept-license and --accept-gdpr on every run - see the argument
# list in server/util/speedtest.js - so there is no acceptance for it to store
# and nothing for it to re-prompt about. Which matters here, because the
# installation root stays with root below and this $HOME is therefore not
# writable by the account that names it.
#
# What the coupling does cost is a stale $HOME: useradd only runs when the
# account is missing, so reinstalling at a different -d path leaves the home
# pointing at the old one.
#
# The sandbox below is written against $INSTALLATION_PATH rather than against
# /opt, because -d puts it anywhere. ReadWritePaths names it explicitly, so
# ProtectSystem=full cannot make the one directory the service writes read-only
# - which is what "-d /usr/local/myspeed" would otherwise do, leaving a service
# that starts, fails to create its data folders, and restarts for ever behind a
# banner saying the install completed.
#
# ProtectHome is deliberately not among them: it makes /home and /root
# inaccessible, and "-d /root/myspeed" is a path a root user typing this command
# will reach for. That path is handled below by falling back to root rather than
# by the sandbox, but a directive that would break it for the fallback too is
# still the wrong thing to add.
#
# SERVICE_USER is defined with the other constants at the top of the script.

if ! id -u "$SERVICE_USER" > /dev/null 2>&1 && command -v useradd &> /dev/null; then
    useradd --system --no-create-home --home-dir "$INSTALLATION_PATH" \
        --shell /usr/sbin/nologin "$SERVICE_USER" > /dev/null 2>&1 || true
fi

# Whether an unprivileged account could reach the installation at all.
#
# systemd chdirs to WorkingDirectory and execs ExecStart *after* dropping to
# User=, so every directory above the installation has to be traversable by that
# account. "-d /root/myspeed" is the case: /root is 0700 root:root, and handing
# over the installation never touches /root itself, so the service fails chdir
# with EACCES and Restart=always turns that into a permanent loop behind a banner
# saying the install completed. Asked rather than assumed, because that failure
# is invisible until somebody opens the port.
#
# The other-execute bit is what decides it: this account is in no group of the
# directories above it, so group permissions cannot help.
reachable_by_service() {
    local directory="$1"
    local parent

    while :; do
        [ -n "$(find "$directory" -maxdepth 0 -perm -o=x 2>/dev/null)" ] || return 1

        # Stop where the walk stops moving, rather than at "/" alone. Only an
        # absolute path ever reaches "/": `dirname "."` is ".", so a relative
        # one - which `-d myspeed` gives - climbed for ever, hanging the
        # installer in a loop no message explained and only Ctrl-C ended.
        parent=$(dirname "$directory")
        [ "$parent" = "$directory" ] && return 0
        directory="$parent"
    done
}

# Falling back rather than failing, in both directions. A system with no useradd,
# and a path the account cannot reach, each still get a working install: a unit
# naming an account that does not exist, or one that cannot chdir to its own
# directory, starts nothing at all - which is worse than the privilege being
# dropped here. Said out loud, because these are the cases where the install is
# less safe than it reads.
SERVICE_ACCOUNT="root"
SERVICE_FALLBACK=""

if ! id -u "$SERVICE_USER" > /dev/null 2>&1; then
    SERVICE_FALLBACK="the \"$SERVICE_USER\" account could not be created"
elif ! reachable_by_service "$INSTALLATION_PATH"; then
    SERVICE_FALLBACK="$INSTALLATION_PATH cannot be reached by an unprivileged account"
else
    SERVICE_ACCOUNT="$SERVICE_USER"
fi

# The mode of the data directory, not only its owner. storage.db is created
# inside it by the server under systemd's default 022 umask - 0644 in a 0755
# directory - and it holds the admin password hash and the integration secrets,
# so at that mode any local account can read it. chown says who owns the
# directory; 700 is what says no other account may walk into it. Stated rather
# than left to the umask, the way the installation root's 755 is above - the root
# needs the traversal the service's account depends on, and the data directory
# needs the opposite.
#
# Above the branch rather than inside it, which is where it started out. Beside
# the chown it covered only the installs that got a service account: the root
# fallback - no useradd on the host, or a path an unprivileged account cannot
# reach - created no data directory at all, so the server's own folder helper
# made one on first boot at whatever the umask allowed. That is the install this
# script prints a warning about, and it was the one whose database any local
# account could read. The helper now states the same 700 for the installs that
# never run this script at all.
#
# Three cases and not one, because the mode of a directory this script makes and
# the mode of a directory it merely found are different questions - the same
# distinction the installation root's own chmod draws above. Hoisted here as a
# bare mkdir and an unconditional chmod, it answered both with 700.
#
# A symlink that points somewhere is left entirely alone. chmod follows one, so
# a mode stated here lands on the far end of it: an operator who moved data onto
# another volume decided that directory's mode somewhere this script cannot see,
# and the server writes this path as an unprivileged account, so a link planted
# under a compromise is the other thing that can be waiting at the end of it.
#
# The handover below says -h for the same reason docker-entrypoint.sh does, and
# for the same two directories: this tree is written by the unprivileged service
# account, so a link planted under it by a compromise is waiting for the next
# upgrade, which runs as root. GNU's chown already refuses to follow links under
# -R - its default is -P, verified against coreutils 9.1 for an operand link and
# for one planted inside the tree alike - but POSIX leaves -R without -H/-L/-P
# unspecified, and a property that keeps root from re-owning an arbitrary file
# should be stated in the command rather than trusted to a default. -h beside -R
# is the same GNU/busybox/BSD extension the entrypoint already relies on, and on
# the hosts this installer supports it changes nothing but the saying.
#
# What is left alone is said in full, because it is more than the mode. With -h
# the handover below changes a link itself and never the directory at the far
# end. An operator told only that "permissions are left as they were found" is
# not told the thing that stops the server booting, which is that the account
# named in the unit cannot open a database in a directory it does not own.
#
# A link this script cannot work with never reaches here at all. Whether the
# target is a directory is a precondition, not a decision about a mode, and it is
# settled at the top of the file with the other preconditions - before the
# service is stopped and before the binary is replaced, which is the only point
# at which refusing costs the operator nothing. What is left in the arm below
# acts on nothing, which is why it can stay where it is.
#
# A directory this script creates gets 700, checked the way the installation
# root's mkdir is: `[ ! -d ]` is also true of a path already taken by a regular
# file, there is no `set -e`, and an unchecked mkdir then falls through to a
# chmod that rewrites whatever is at that path, as root, on its way to aborting.
#
# A directory that was already there keeps the mode its operator gave it, less
# the world bits. Retightening it to 700 would silently overrule someone who had
# opened it to a backup group - 0750 root:backup stays 0750 root:backup - and
# what this script says above is that a directory already on disk is theirs. But
# an installer older than that 700 created this one at the umask's 0755, so an
# upgrade of such an install is carrying a world-readable storage.db and this is
# the only moment anything is placed to notice. `o-rwx` is the part of the mode
# nobody chooses on purpose.
if [ -L "$INSTALLATION_PATH/data" ]; then
    echo -e "$YELLOW⚠ Warning: $NORMAL $INSTALLATION_PATH/data is a link, so neither its mode nor its ownership is changed."
    echo -e "$NORMAL The directory it points at must be readable and writable by \"$SERVICE_ACCOUNT\", or MySpeed cannot open its database."
    sleep 2
elif [ ! -d "$INSTALLATION_PATH/data" ]; then
    if ! mkdir -p "$INSTALLATION_PATH/data"; then
        echo -e "$RED✗ Could not create $INSTALLATION_PATH/data.$NORMAL Check that the installation"
        echo -e "$NORMAL directory is writable and that the path is not already taken by a file."
        recover_before_start
        exit 1
    fi

    if ! chmod 700 "$INSTALLATION_PATH/data"; then
        echo -e "$RED✗ Could not secure $INSTALLATION_PATH/data."
        recover_before_start
        exit 1
    fi
else
    if ! chmod o-rwx "$INSTALLATION_PATH/data"; then
        echo -e "$RED✗ Could not secure $INSTALLATION_PATH/data."
        recover_before_start
        exit 1
    fi
fi

if [ "$SERVICE_ACCOUNT" = "$SERVICE_USER" ]; then
    # These two and nothing else. The server writes its database, its logs and
    # the CLI it downloads under `data` and `bin`, and writes nothing at the
    # installation root - so handing over those two means the account never
    # needs the root, and a recursive chown never leaves the directories this
    # script made. `bin` is created here because only an installation with a
    # service account has anything to hand it to; `data` is made above, for
    # both.
    #
    # It used to hand over $INSTALLATION_PATH whole, behind a check that the
    # path held a `myspeed` file. That check could not work: the script writes
    # that file itself a few lines above, so it passed for any path on a host
    # that had none - "-d /opt" re-owned every other application under /opt, and
    # "-d /" the filesystem. It fired only when `myspeed` was a *directory*,
    # which is a real prior install one level down: exactly the wrong way round.
    #
    # Leaving the binary with root is worth having for itself: the account that
    # runs it cannot rewrite it.
    #
    # Before the service is registered, not after - on an upgrade these are
    # owned by root because that is what installed them, and the first thing the
    # new account would otherwise do is fail to open its own database.
    #
    # The user only, not user:group - useradd --system creates a matching group
    # on Debian and RHEL but not everywhere, and a chown that names a group that
    # does not exist changes nothing at all.
    if ! mkdir -p "$INSTALLATION_PATH/bin"; then
        echo -e "$RED✗ Could not create $INSTALLATION_PATH/bin."
        recover_before_start
        exit 1
    fi
    if ! chown -Rh "$SERVICE_USER" "$INSTALLATION_PATH/data" "$INSTALLATION_PATH/bin"; then
        echo -e "$RED✗ Could not give $SERVICE_USER access to the MySpeed data and binaries."
        recover_before_start
        exit 1
    fi
else
    echo -e "$YELLOW⚠ Warning: $NORMAL $SERVICE_FALLBACK, so MySpeed will run as root."
    sleep 2
fi

# ExecStart and ReadWritePaths split quoted words; WorkingDirectory does not.
# Unsupported executable characters have already been refused by preflight.
systemd_path() {
    local value="${1//%/%%}"
    printf '"%s"' "$value"
}

if command -v systemctl &> /dev/null; then
  UNIT_DIRECTORY=$(systemd_path "$INSTALLATION_PATH")
  UNIT_WORKING_DIRECTORY="${INSTALLATION_PATH//%/%%}"
  UNIT_EXECUTABLE=$(systemd_path "$INSTALLATION_PATH/myspeed")
  # The executable path is literal; disable environment expansion of argv[0]
  # too when the path contains a dollar, instead of changing the executable.
  case "$INSTALLATION_PATH" in
      *'$'*) UNIT_EXECUTABLE=":$UNIT_EXECUTABLE" ;;
  esac
  if ! cat << EOF > "$SERVICE_FILE"
[Unit]
Description=MySpeed
# network.target only means the stack exists; the first scheduled test and the
# interface probe want an address and a route.
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=$UNIT_EXECUTABLE
Restart=always
# Without a pause systemd restarts after 100ms and gives up for good after five
# starts in ten seconds - a boot whose data mount is late left the service dead.
RestartSec=5
User=$SERVICE_ACCOUNT
# MySpeed-WorkingDirectory-Encoding: percent-v1
WorkingDirectory=$UNIT_WORKING_DIRECTORY
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ReadWritePaths=$UNIT_DIRECTORY
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true

[Install]
WantedBy=multi-user.target
EOF
  then
    echo -e "$RED✗ Could not write the MySpeed service definition."
    recover_before_start
    exit 1
  fi
  if ! systemctl daemon-reload; then
    echo -e "$RED✗ Could not reload the MySpeed service definition."
    recover_before_start
    exit 1
  fi

  if ! systemctl is-enabled myspeed &> /dev/null; then
    echo -e "$NORMALℹ MySpeed will be added to autostart..."
    sleep 1
    systemctl enable myspeed
  fi

  echo -e "$NORMALℹ MySpeed service is starting..."
  sleep 1
  RESTART_SUCCEEDED=true
  systemctl restart myspeed || RESTART_SUCCEEDED=false

  # The one step nothing checked. Every other failure in this script is caught
  # and named, on the grounds that a permanent crash loop announced as a
  # finished installation is worse than stopping - and then a unit that never
  # came up reached the completion banner and exited 0 all the same. Settled
  # for a moment first: restart returns as soon as systemd has taken the job,
  # not when the service is up.
  sleep 2

  if [ "$RESTART_SUCCEEDED" != true ] || ! systemctl is-active --quiet myspeed; then
    echo -e "$RED✗ The MySpeed service did not start."
    if ! systemctl stop myspeed; then
      echo -e "$RED✗ Could not stop the failed MySpeed service; check its state before manual recovery."
    fi
    if [ -n "$PREVIOUS_BINARY" ]; then
      echo -e "$NORMAL Previous executable retained at $PREVIOUS_BINARY."
      echo -e "$NORMAL Check database migration compatibility before manually restoring it; no database has been rolled back."
    fi
    if [ -n "$PREVIOUS_UNIT" ]; then
      echo -e "$NORMAL Previous service definition retained at $PREVIOUS_UNIT."
    fi
    echo -e "$NORMALℹ See what it said with: journalctl -u myspeed -n 50 --no-pager"
    exit 1
  fi
fi

# Only this successful attempt's backups are disposable.
if [ -n "$PREVIOUS_BINARY" ]; then rm -f "$PREVIOUS_BINARY"; fi
if [ -n "$PREVIOUS_UNIT" ]; then rm -f "$PREVIOUS_UNIT"; fi

clear

if ! command -v systemctl &> /dev/null; then
    echo -e "$YELLOW⚠ Warning: $NORMAL Your Linux system currently does not support starting MySpeed in the background. \"systemd\" is required for this purpose."
    echo -e "$BLUEℹ Info: $NORMAL You can start MySpeed manually by running: $INSTALLATION_PATH/myspeed"
    sleep 5
fi

clear
echo -e "$GREEN-$NORMAL-$GREEN-$NORMAL-$GREEN-$NORMAL-$GREEN-$NORMAL-$GREEN-$NORMAL-$GREEN-$NORMAL-$GREEN-$NORMAL-$GREEN-$NORMAL-$GREEN-$NORMAL-"
echo -e "$GREEN✓ Installation completed: $NORMAL MySpeed has been installed under $INSTALLATION_PATH."
# The address is a convenience, and the lookup is judged whole: -f turns an
# HTTP error page into a failure instead of an address, and a failed or timed
# out lookup is discarded outright - command substitution keeps whatever
# partial bytes arrived before a timeout, so splicing a fallback onto curl's
# output would print half an address for a slow link.
PUBLIC_ADDRESS=$(curl -sf --max-time 5 ifconfig.me) || PUBLIC_ADDRESS=""
if [ -z "$PUBLIC_ADDRESS" ]; then
  PUBLIC_ADDRESS="<this-server's-address>"
fi

echo -e "You can access the web interface in your browser at$BLUE http://$PUBLIC_ADDRESS:5216$NORMAL."
# Whether there is a service to restart, not whether the directory the script
# has been sitting in exists - it always does by here, so this hint was printed
# even on the host that was told five lines earlier to start MySpeed by hand.
if command -v systemctl &> /dev/null; then
  echo -e "$BLUEℹ Info:$NORMAL To restart MySpeed:$BLUE systemctl restart myspeed"
fi
echo -e "$GREEN-$NORMAL-$GREEN-$NORMAL-$GREEN-$NORMAL-$GREEN-$NORMAL-$GREEN-$NORMAL-$GREEN-$NORMAL-$GREEN-$NORMAL-$GREEN-$NORMAL-$GREEN-$NORMAL-"
