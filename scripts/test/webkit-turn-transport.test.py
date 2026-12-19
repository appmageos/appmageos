"""Exercise the TURN guard extracted from a prepared WebKit source tree."""
from pathlib import Path
import re
import subprocess
import sys


source = (Path(sys.argv[1]) / "Source/WebCore/Modules/mediastream/RTCPeerConnection.cpp").read_text()
turn = source.split('if (serverURL.protocolIs("turn"_s) || serverURL.protocolIs("turns"_s)) {', 1)[1]
guard = re.match(r'\s*if \((.*?)\)\s*return Exception \{ ExceptionCode::SyntaxError, "Invalid TURN URL query string"_s \};', turn, re.S)
assert guard and "server.credential.isNull()" in turn, "unexpected WebKit source"

# Compile only the expression, with the query semantics of WTF::URL. No
# network, linker or WebKit build. The old expression fails for UDP and TCP.
fixture = r"""
#include <string_view>
using namespace std::literals;
constexpr char lower(char c) { return c >= 'A' && c <= 'Z' ? c + 32 : c; }
constexpr bool equalIgnoringASCIICase(std::string_view a, std::string_view b) {
    if (a.size() != b.size()) return false;
    for (size_t i = 0; i < a.size(); ++i) if (lower(a[i]) != lower(b[i])) return false;
    return true;
}
struct Query : std::string_view {
    constexpr Query(std::string_view text) : std::string_view(text) { }
    constexpr size_t findIgnoringASCIICase(std::string_view s) const {
        for (size_t i = 0; i < size(); ++i)
            if (equalIgnoringASCIICase(substr(i, s.size()), s)) return i;
        return npos;
    }
};
struct URL {
    std::string_view suffix;
    constexpr bool hasQuery() const { return !suffix.empty(); }
    constexpr Query query() const { return suffix.substr(1); }
};
constexpr bool rejected(URL serverURL) { return GUARD; }
"""
fixture = fixture.replace("GUARD", guard[1].replace('"_s', '"sv'))
for suffix in ("", "?transport=udp", "?transport=tcp", "?Transport=TCP"):
    fixture += f'static_assert(!rejected({{"{suffix}"}}));\n'
for suffix in ("?", "?transport=", "?transport=tls", "?xtransport=udp", "?transport=udp&x",
               "?transport=tcp&transport=udp", "?transport=tcpX", "?x=udp", "??transport=udp"):
    fixture += f'static_assert(rejected({{"{suffix}"}}));\n'
subprocess.run(["c++", "-std=c++20", "-fsyntax-only", "-x", "c++", "-"],
               input=fixture, text=True, check=True)
