# Sourced by scripts/just/build-webkit.sh from the repository root.
version=2.54.5-1
hash=e456fd5bfcf3a6757687e39b9a7e9109a578d698f2c13509aeb15d77b61195f3
flags='-D ENABLE_WEB_RTC=ON -D ENABLE_MEDIA_STREAM=ON -D USE_GSTREAMER_WEBRTC=ON -D USE_LIBRICE=ON'

# Arch's own librice isn't in the pinned snapshot: appmage-librice (patched) takes its place.
prepare_webkit() {
    [[ $(sha256sum "$1" | cut -d' ' -f1) == "$hash" ]] || { echo 'PKGBUILD digest mismatch' >&2; exit 1; }
    sed -e 's/^pkgrel=1$/pkgrel=1.4/' -e "/^    -D PORT=GTK/a\    $flags" \
        -e '/^  librice$/d' -e '/^depends=(/a\  appmage-librice=0.4.3-3' \
        -e '/^makedepends=(/a\  libnice' \
        "$1" >"$2"
    # Replace makepkg's default LTO choice before CMake initializes its cache.
    sed -i '/^  cmake -S /i\  export CFLAGS="${CFLAGS//-flto=auto/} -flto=thin"\n  export CXXFLAGS="${CXXFLAGS//-flto=auto/} -flto=thin"\n  export LDFLAGS="${LDFLAGS//-flto=auto/} -flto=thin"' "$2"
    # Apply in build(), because makepkg --noextract skips prepare on the warm tree.
    cat >>"$2" <<'PATCH'
apply_turn_patch() {
  apply_webcore_patch "Modules/mediastream/$1" "${@:2}"
}
# Arguments: file under Source/WebCore, patch, patch digest, digest before, digest after.
apply_webcore_patch() {
  local source="webkitgtk-$pkgver/Source/WebCore/$1"
  local patch_file="/opt/$2"
  echo "$3  $patch_file" | sha256sum -c - || return 1
  # $6: digest of the same file after a later patch, which a warm tree
  # (makepkg --noextract) already carries.
  if [[ -n ${6:-} && $(sha256sum "$source" | cut -d' ' -f1) == "$6" ]]; then
    return 0
  fi
  if [[ $(sha256sum "$source" | cut -d' ' -f1) == "$4" ]]; then
    patch -d "webkitgtk-$pkgver" -p1 --batch --fuzz=0 < "$patch_file" || return 1
  fi
  echo "$5  $source" | sha256sum -c -
}
apply_socket_fix() {
  # A warm tree (makepkg --noextract) may carry an older revision of a patch.
  # Restore every patched file from the verified source archive first, so each
  # patch applies to pristine upstream text; patching refreshes their mtimes.
  local base="webkitgtk-$pkgver/Source" kept=../.compiled file
  local patched=(
    "$base/WebCore/Modules/mediastream/RTCPeerConnection.cpp"
    "$base/WebCore/Modules/mediastream/gstreamer/GStreamerIceStream.cpp"
    "$base/WebCore/Modules/mediastream/gstreamer/GStreamerIceAgent.cpp"
    "$base/WebCore/Modules/modern-media-controls/controls/adwaita-inline-media-controls.js"
    "$base/WebCore/Modules/modern-media-controls/controls/inline-media-controls.js"
    "$base/WebCore/platform/graphics/adwaita/MenuListAdwaita.cpp"
    "$base/WebCore/platform/graphics/ImageBuffer.h"
    "$base/WebCore/platform/graphics/skia/GraphicsContextSkia.cpp"
    "$base/WebCore/platform/graphics/skia/GraphicsContextSkia.h"
    "$base/WebCore/platform/graphics/skia/ImageBufferSkiaAcceleratedBackend.cpp"
    "$base/WebCore/platform/graphics/skia/ImageBufferSkiaAcceleratedBackend.h"
    "$base/WebCore/platform/graphics/skia/PlatformDisplaySkia.cpp"
    "$base/WebCore/platform/graphics/texmap/coordinated/CoordinatedBackingStoreProxy.cpp"
    "$base/WebCore/platform/graphics/gstreamer/MediaPlayerPrivateGStreamer.cpp"
    "$base/WebCore/platform/mediastream/gstreamer/DesktopPortal.cpp"
    "$base/WebCore/platform/sql/SQLiteDatabase.cpp"
    "$base/WebCore/platform/sql/SQLiteDatabase.h"
    "$base/WebKit/NetworkProcess/storage/SQLiteStorageArea.cpp"
    "$base/WebKit/NetworkProcess/webrtc/rice/RiceBackend.cpp"
    "$base/WebKit/UIProcess/API/glib/WebKitWebView.cpp"
    "$base/WebKit/WebProcess/WebPage/CoordinatedGraphics/DrawingAreaCoordinatedGraphicsGLib.cpp"
    "$base/WebKit/WebProcess/WebPage/CoordinatedGraphics/DrawingAreaCoordinatedGraphicsGLib.h"
    "$base/WebKit/WebProcess/WebPage/WebPage.cpp"
    "$base/WebKit/NetworkProcess/NetworkLoadScheduler.cpp"
    "$base/WebKit/NetworkProcess/NetworkLoadScheduler.h"
    "$base/WebKit/UIProcess/Launcher/glib/BubblewrapLauncher.cpp"
    "$base/WebKit/UIProcess/Launcher/glib/XDGDBusProxy.cpp"
  )
  bsdtar -xf "webkitgtk-$pkgver.tar.xz" "${patched[@]}" || return 1
  local controls="webkitgtk-$pkgver/Source/WebCore/Modules/modern-media-controls/controls"
  echo "7b466e4392ea7059e4df51d75a99a02f06dfc0bb41b39ad87725d5effbbc5a43  $controls/inline-media-controls.js" | sha256sum -c - || return 1
  apply_webcore_patch Modules/modern-media-controls/controls/adwaita-inline-media-controls.js 0011-webkit-fullscreen-button.patch \
    afb003c47f3e473a4c4dc91b7e05b992ed1ff8d4fedde075b4a9caccd8cca065 \
    c2db5e2f73d91ba1ef9af272595b9a962699ca710b1bfa1741b5fdd08074953f \
    5017b43957d228f8aaf846eefdbcfaaf629c5d5b83df2c11c0923fd36e2e1235 || return 1
  echo "352231355c745b214ee36c13dba3fed6b00eb8e02c05b1c9f1ccf4fafa23466f  $controls/inline-media-controls.js" | sha256sum -c - || return 1
  apply_webcore_patch platform/graphics/adwaita/MenuListAdwaita.cpp 0012-webkit-styled-select.patch \
    142222608bd74187dee7d2234376707c029309d03ec10979dac770639bd45c02 \
    9a3f280ed361c14f86c0b48a7dfafb76ab42e0accc80c9dea045bcc2e7e4c6b2 \
    6a69e46258a863cfa0f66d66b0b104aabcbce34543130d2b4fee04fed2e21683 || return 1
  apply_webcore_patch platform/graphics/texmap/coordinated/CoordinatedBackingStoreProxy.cpp 0016-webkit-tile-height.patch \
    b075b6aa853eea8301c180306eaa959df22e8917d6f80da78cfddfb624b178a5 \
    e6526477e606d6cc0053e373e014e82be50b095acef82bfdc760c0b6c3e6b47c \
    546ab0af65b341d7b454095e3076a46f4ab75753282bd666cf45daa0f45f3120 || return 1
  apply_webcore_patch platform/graphics/skia/PlatformDisplaySkia.cpp 0017-webkit-msaa-probe-purge.patch \
    62978dae592a676bbac5a9af892d5947c91e4b88f923fab125dc637db9e62aa2 \
    e5b9c6e93553c74d3536d3a5ed4a58c028f907396a74b7cd2c20acc580f41b05 \
    7053bcde02b5f64ed58368dead2c04854300dad31bb7b92194211d83ceb490c8 || return 1
  apply_webcore_patch platform/mediastream/gstreamer/DesktopPortal.cpp 0019-webkit-portal-timeout.patch \
    72c12b3745e3ded605d1d4720ce3699003fb458937b373861a48dd6b168c5519 \
    fbec515c37a217117062c186151885c093eb398400760299d30eb52b7cbf3c04 \
    5e18f42cccf54083818cde35a66ef08e14579bec33e83c619334d84051bf29c7 \
    98f95cbb5a2040aa3b2d0f5d3cd4b1cd90ca664ce432d258031c59ec81fb97b8 || return 1
  apply_webcore_patch platform/mediastream/gstreamer/DesktopPortal.cpp 0022-webkit-portal-error.patch \
    c5f4e626de7608f6d32e546e40579993c915f6fbfe188bf89fd4794fc0108506 \
    5e18f42cccf54083818cde35a66ef08e14579bec33e83c619334d84051bf29c7 \
    98f95cbb5a2040aa3b2d0f5d3cd4b1cd90ca664ce432d258031c59ec81fb97b8 || return 1
  local instance=/opt/0021-webkit-portal-instance.patch
  echo "74e6fa9aadd5737cb997e6e57ef6b18ddce5449f179b772f624dd5138d868f50  $instance" | sha256sum -c - || return 1
  sha256sum -c - <<SUMS || return 1
e9d8446a19fd99ce111547477d4c0402d7c9bedc7f305ae005cca11789116548  $base/WebKit/UIProcess/Launcher/glib/BubblewrapLauncher.cpp
1150a3b516b21be0cf903f7439650b6064ea9c8c73fa073532723a16ba4b1a14  $base/WebKit/UIProcess/Launcher/glib/XDGDBusProxy.cpp
SUMS
  patch -d "webkitgtk-$pkgver" -p1 --batch --fuzz=0 < "$instance" || return 1
  sha256sum -c - <<SUMS || return 1
879659448db219504d3e7fddb94a03f00622096548dbccb0d62ba743da8b0977  $base/WebKit/UIProcess/Launcher/glib/BubblewrapLauncher.cpp
8f342a63524e593747da8b97e32c04d758d1a2cb1b6ffcb0bc4ad214e14a6969  $base/WebKit/UIProcess/Launcher/glib/XDGDBusProxy.cpp
SUMS
  apply_webcore_patch platform/graphics/gstreamer/MediaPlayerPrivateGStreamer.cpp 0020-webkit-mediastream-player.patch \
    484db0a06082ab1d3f0730c4fe0de06a26b90bb1e70ee987aea054d380c43866 \
    fde3a8f122a6b877ae88b7c413befa3ee9ae081e0eda6efe91a6da601f950284 \
    8bf0ffb46c6d906633412ea5224c2e728d65ef69c5900e5e94abc30cab25e21d || return 1
  local checkpoints=/opt/0014-webkit-localstorage-checkpoints.patch
  echo "e2fe11be0af772cf6c398de6e49cbc6152de1ee0117f98de6d489327c67eceba  $checkpoints" | sha256sum -c - || return 1
  sha256sum -c - <<SUMS || return 1
fa1ef8915c0372230ba14dc6a73320fafbe9dad90503d3eef04287060fcbb67c  $base/WebCore/platform/sql/SQLiteDatabase.cpp
fc7c52cafd6249ac2a663666cec5c765adc795ddc24af0584c93f779e4ed5241  $base/WebCore/platform/sql/SQLiteDatabase.h
68fa253cb22e3e068705e667844f9d316c75415853e66cadb18b038143f031c2  $base/WebKit/NetworkProcess/storage/SQLiteStorageArea.cpp
SUMS
  patch -d "webkitgtk-$pkgver" -p1 --batch --fuzz=0 < "$checkpoints" || return 1
  sha256sum -c - <<SUMS || return 1
dd2829b4fa113a22451869ea64bfd4cac90796c7caeb90057c2db3d594954e5c  $base/WebCore/platform/sql/SQLiteDatabase.cpp
c92c10a54d0c17fa3d04b42d36313514dad9cab99348a21b6f6cc5db72973ee1  $base/WebCore/platform/sql/SQLiteDatabase.h
e7e3459779ee1e1a542142647b7567db32d3525a88e918366bd37bdc36008c50  $base/WebKit/NetworkProcess/storage/SQLiteStorageArea.cpp
SUMS
  local msaa=/opt/0015-webkit-msaa-canvas-only.patch
  echo "3dedfe78709344e893c16d2561cc857ef73300f517a5fdab27342a5fe70ef594  $msaa" | sha256sum -c - || return 1
  sha256sum -c - <<SUMS || return 1
f8ee20197bc3e2f7606a0a918ccbaff29e8470bcd6dcb477abf06fb0e5c74d17  $base/WebCore/platform/graphics/ImageBuffer.h
f603c3f08bae487cd6de14d557681637e16b8f8c3ca319d28bb9978eb12ea7ee  $base/WebCore/platform/graphics/skia/GraphicsContextSkia.cpp
3374b48f4abc5dba02d8af3fbe7006f4ec510d4abe88a7bbf44cf2244fb0f9e5  $base/WebCore/platform/graphics/skia/GraphicsContextSkia.h
b2fdff1420969c71927e6705082dd0499fee6e52a80e79c2dfe0055251667c55  $base/WebCore/platform/graphics/skia/ImageBufferSkiaAcceleratedBackend.cpp
35965aebb9d83535894c5dfccbab264e842f0aeabf7e3a881da2b6db335cb4eb  $base/WebCore/platform/graphics/skia/ImageBufferSkiaAcceleratedBackend.h
SUMS
  patch -d "webkitgtk-$pkgver" -p1 --batch --fuzz=0 < "$msaa" || return 1
  sha256sum -c - <<SUMS || return 1
0aa1a65364d3894c8c33cf28e0dbbc19b1e33bdb06c1aa4093727263ff2a1d34  $base/WebCore/platform/graphics/ImageBuffer.h
3e77f070d625bed5ec72aee5f12a8ddc65fd6b8ff1e7f80de84b3863f6f1a111  $base/WebCore/platform/graphics/skia/GraphicsContextSkia.cpp
abd95b3a3fd2d14e7c6b689b462a3ca4bfe074ec19c0a75ad279a940f7d6fb6a  $base/WebCore/platform/graphics/skia/GraphicsContextSkia.h
b11af96cb556de9c4ad09e081a6351a100e7f31cfca5194133811cc7ed7636de  $base/WebCore/platform/graphics/skia/ImageBufferSkiaAcceleratedBackend.cpp
55325578e7b694eda037e314deab030c2ada132eebea492960db2e27ab96b013  $base/WebCore/platform/graphics/skia/ImageBufferSkiaAcceleratedBackend.h
SUMS
  local hidden=/opt/0018-webkit-hidden-page-memory.patch
  echo "e4570bea16f417bb6e19ea6cde1b253dbfd138d4eaa0a465c9caf1c5da8b12c2  $hidden" | sha256sum -c - || return 1
  sha256sum -c - <<SUMS || return 1
a648b026cb3bcb4c553e6869d583e9438e0d3797de220e61b3f24b8db2669f03  $base/WebKit/WebProcess/WebPage/CoordinatedGraphics/DrawingAreaCoordinatedGraphicsGLib.cpp
b0d8dcf5a1476492ba03d7625a6022f6461a28d58c15f7ee093d5ea43eaed66e  $base/WebKit/WebProcess/WebPage/CoordinatedGraphics/DrawingAreaCoordinatedGraphicsGLib.h
93cbc93699a721da8845a0d8ea3ca10c26a220c4b51ab2f0d970967948171aab  $base/WebKit/WebProcess/WebPage/WebPage.cpp
SUMS
  patch -d "webkitgtk-$pkgver" -p1 --batch --fuzz=0 < "$hidden" || return 1
  sha256sum -c - <<SUMS || return 1
a24ce54ed0edf97c9eb771f9a02a62055fa897a648a8060ce4deb69e1be8c5e5  $base/WebKit/WebProcess/WebPage/CoordinatedGraphics/DrawingAreaCoordinatedGraphicsGLib.cpp
959998805f53eb856e33d9a0b4432a0d58068fbc0c0dd5751cc013dac79cb3a0  $base/WebKit/WebProcess/WebPage/CoordinatedGraphics/DrawingAreaCoordinatedGraphicsGLib.h
9a4862b8ed529f1f0bf020bf2d5a932b1a7512ec8a3f0cafbd720ce6019cac21  $base/WebKit/WebProcess/WebPage/WebPage.cpp
SUMS
  apply_turn_patch RTCPeerConnection.cpp 0006-webkit-turn-transport.patch \
    8e8a7f93c94e5a3babc8fc7c910fbd1db7f48ccf1f08a3f327878b73850eed05 \
    df28a19ea9c3770454c39851c40e363b1545b2e3dff52a06b2166874381b38b3 \
    27a2210cabda9514e8cdc329b1209da6897d1c66d1f4651fb0f38a62033485b2 || return 1
  apply_turn_patch gstreamer/GStreamerIceStream.cpp 0007-webkit-turn-pairs.patch \
    5913e0294cb82733c0fa51a89b4c34d32fa089e0f507a2b82bbf189069612dbd \
    78d836fd0b142587bfd29a4aa3de0d45f15f0db996695f345acb3d8517558031 \
    99734b3bfcb3d137256e2374b3b4848e934485f54702ca23880c5494b4fb9547 \
    bfc77f984ac59a674137f8ab529d27ddea995e76584050bc2f234c61ce3ca69c || return 1
  apply_turn_patch gstreamer/GStreamerIceStream.cpp 0010-webkit-turn-recv-component.patch \
    378d67402ea2d62f84576675ba6ea39bfd0ce23eebb58e258931fd988b14ee92 \
    99734b3bfcb3d137256e2374b3b4848e934485f54702ca23880c5494b4fb9547 \
    bfc77f984ac59a674137f8ab529d27ddea995e76584050bc2f234c61ce3ca69c || return 1
  local view=webkitgtk-$pkgver/Source/WebKit/UIProcess/API/glib/WebKitWebView.cpp
  local reload=/opt/0003-webkit-reload-expired.patch
  echo "fa4ceb644a8dd092c19d06b8467a3df218de82dcb919d703b7c61e3bbcd890fc  $reload" | sha256sum -c - || return 1
  if [[ $(sha256sum "$view" | cut -d' ' -f1) == d2f117000c3db84a6fe657934a5978037a6074bf2f019dee30c7f9e0404dd26d ]]; then
    patch -d "webkitgtk-$pkgver" -p1 --batch --fuzz=0 < "$reload" || return 1
  fi
  local scheduler=webkitgtk-$pkgver/Source/WebKit/NetworkProcess/NetworkLoadScheduler
  local limit=/opt/0004-webkit-h2-scheduling.patch
  local warmup=/opt/0005-webkit-browser-warmup.patch
  echo "c4aaa0daf7e24ed4de51288bf19b362bd7d2f06963f1cb55bd36cc76cef331e9  $limit" | sha256sum -c - || return 1
  echo "1db5d8cbf992e3fb57facc98c14fdc0b8453474c21fea19c7e83876a4243621e  $warmup" | sha256sum -c - || return 1
  if [[ $(sha256sum "$scheduler.cpp" | cut -d' ' -f1) == 952d6fa219d40083e1580cc30a5c7161ac7a352d3a3f69d25190c0e0d0caf9e0 ]]; then
    echo "8d1acb79efb34b36c2334f9cf4be28aad320d161cfc739f4e033d3fb7558e242  $scheduler.h" | sha256sum -c - || return 1
    patch -d "webkitgtk-$pkgver" -p1 --batch --fuzz=0 < "$limit" || return 1
  fi
  echo "13c7b8d9db64b45cf5282fc028e417901063cfb4aed67183ebf3e64f65acce5c  $scheduler.cpp" | sha256sum -c - || return 1
  echo "04560ccc6002a16b4baf6972166eba7fe89a70d59f65affb3e9847d0df67480c  $scheduler.h" | sha256sum -c - || return 1
  if [[ $(sha256sum "$view" | cut -d' ' -f1) == 73f6258fd8fc09266df31ed0b5874d2281e7cc64a0d5bde11c83282320121b8f ]]; then
    patch -d "webkitgtk-$pkgver" -p1 --batch --fuzz=0 < "$warmup" || return 1
  fi
  echo "9e7d8ad542be8fafd0f50e2a968386e7629e9feb679737707ea93e8dc11f4268  $view" | sha256sum -c - || return 1
  local source=webkitgtk-$pkgver/Source/WebKit/NetworkProcess/webrtc/rice/RiceBackend.cpp
  local fix=/opt/0001-webkit-rice-sockets.patch
  echo "2939de4760108c594cbb801e04cc11d6df55ab92637e7238527fbea3642a963a  $fix" | sha256sum -c - || return 1
  if [[ $(sha256sum "$source" | cut -d' ' -f1) == a9a23de7cb3a738390bd99688c320c19c5f87e19afc5aab90ff2f6a96bff7da5 ]]; then
    patch -d "webkitgtk-$pkgver" -p1 --batch --fuzz=0 < "$fix" || return 1
  fi
  local agent=webkitgtk-$pkgver/Source/WebCore/Modules/mediastream/gstreamer/GStreamerIceAgent.cpp
  local loops=/opt/0002-webkit-rice-runloops.patch
  echo "d583d74df401fd8eee8a1458b2ee93cece92c365658363193eacffaa69fa73ac  $loops" | sha256sum -c - || return 1
  if [[ $(sha256sum "$source" | cut -d' ' -f1) == dae85aae19f639061b093a500514586449fc57cd6f902d6b606b74ab5481cd39 ]]; then
    echo "c19f3067797d91c8b78bb20d6bafe1550d385ba84a19c04f1c13db771d0e41a7  $agent" | sha256sum -c - || return 1
    patch -d "webkitgtk-$pkgver" -p1 --batch --fuzz=0 < "$loops" || return 1
  fi
  apply_turn_patch gstreamer/GStreamerIceAgent.cpp 0008-webkit-turn-policy.patch \
    ba0be5f8ff79c444140769829a1760384a07a5bbfcdf2348fa926ebfedc1617c \
    2ab73a1cceb735740498831929e839a7baa98c5d22ddb90aa9c10dc54aa38aaf \
    d707f7ac838ce1c35692a38727791a4a88671315e880c81ff407ca13567c2854 || return 1
  local close_fix=/opt/0009-webkit-turn-close.patch
  echo "05afe7157cfee91ab59dea152cd987943ef53814025aef2a2d7bb148f73cd7db  $close_fix" | sha256sum -c - || return 1
  if [[ $(sha256sum "$source" | cut -d' ' -f1) == 3ef970cc1cca5f923502e258bf6dfc41bc2f03b847ffd646dce2c902ba33e90d ]]; then
    patch -d "webkitgtk-$pkgver" -p1 --batch --fuzz=0 < "$close_fix" || return 1
  fi
  echo "a61b400c7c58740df3bbd1625f1d5b28f939d9fca6f05926820c4057c7c2a00e  $source" | sha256sum -c - || return 1
  # A file with the content that the last build compiled gets its old time back,
  # so ninja compiles only what a new or changed patch touches.
  for file in "${patched[@]}"; do
    if cmp -s "$file" "$kept/$file"; then touch -r "$kept/$file" "$file" || return 1
    elif [[ -e $kept/$file ]]; then touch "$file" || return 1; fi
  done
}
PATCH
    sed -i '/^build() {/a\  apply_socket_fix || return 1' "$2"
}

stage_inputs() {
    local webkit=mkosi.custom-packages/webkitgtk-6.0 rice=mkosi.custom-packages/librice
    cp mkosi.custom-packages/libsoup3/PKGBUILD "$1/libsoup3.PKGBUILD"
    cp mkosi.custom-packages/libsoup3/patches/*.patch "$1/"
    cp "$rice/PKGBUILD" "$1/librice.PKGBUILD"
    cp "$webkit"/{Dockerfile,webkit-container.sh} "$webkit"/patches/000{1-webkit-rice-sockets,2-webkit-rice-runloops,3-webkit-reload-expired,4-webkit-h2-scheduling,5-webkit-browser-warmup,6-webkit-turn-transport,7-webkit-turn-pairs,8-webkit-turn-policy,9-webkit-turn-close}.patch "$webkit"/patches/00{10-webkit-turn-recv-component,11-webkit-fullscreen-button,12-webkit-styled-select,14-webkit-localstorage-checkpoints,15-webkit-msaa-canvas-only,16-webkit-tile-height,17-webkit-msaa-probe-purge,18-webkit-hidden-page-memory,19-webkit-portal-timeout,20-webkit-mediastream-player,21-webkit-portal-instance,22-webkit-portal-error}.patch \
       "$rice"/patches/000{1-rice-tcp-unref,2-rice-mixed-recv}.patch "$1/"
}
