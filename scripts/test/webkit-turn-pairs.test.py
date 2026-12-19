"""Compile WebKit's TURN assembly block against a checked Rice boundary."""
from pathlib import Path
import subprocess
import sys
import tempfile

source = (Path(sys.argv[1]) / "Source/WebCore/Modules/mediastream/gstreamer/GStreamerIceStream.cpp").read_text()
start = source.index("auto turnConfigs = webkitGstWebRTCIceAgentGetTurnConfigs")
end = source.index("GRefPtr component", start)
call = source[source.index("auto error = rice_component_gather_candidates", end):].split(";", 1)[0]
args = call.split("riceTransportStorage.data(),", 1)[1]
fixture = r"""
#include <cassert>
#include <memory>
#include <set>
#include <span>
#include <string>
#include <vector>
namespace WTF { using std::move; }
template<class T> using GUniquePtr = std::unique_ptr<T>;
template<class T> struct Vector : std::vector<T> {
    void append(T v) { this->push_back(std::move(v)); }
    bool isEmpty() const { return this->empty(); }
    auto span() { return std::span<T>(*this); }
    auto releaseBuffer() { return std::move(*this); }
};
struct String : std::string { using std::string::string; auto& ascii() const { return *this; } };
struct RiceAddress {
    int id;
    static inline std::set<const RiceAddress*> live;
    RiceAddress(int i): id(i) { live.insert(this); }
    ~RiceAddress() { live.erase(this); }
};
struct RiceTurnConfig { int id, transport, family; };
auto rice_address_new_from_string(const char* s) { return *s ? new RiceAddress(*s-'0') : nullptr; }
int fromRTCIceProtocol(int p) { return p; }
int rice_turn_config_get_client_transport(const RiceTurnConfig* c) { return c->transport; }
auto rice_turn_config_get_addr(const RiceTurnConfig* c) { return new RiceAddress(c->family); }
int rice_address_get_family(const RiceAddress* a) { return a->id % 10; }
auto rice_turn_config_copy(const RiceTurnConfig* c) { return new RiceTurnConfig(*c); }
using Pairs = std::multiset<std::pair<int,int>>;
void run(std::vector<RiceTurnConfig> servers, Pairs expected) {
    struct { std::vector<std::pair<String,int>> turnAddresses; } gatherResult{
        {{"4",1},{"4",2},{"",1},{">",1},{"6",2}}}; // IDs 4 and 14 are two IPv4 interfaces.
    auto agent = std::make_unique<int>();
    auto webkitGstWebRTCIceAgentGetTurnConfigs = [&](int*) {
        Vector<GUniquePtr<RiceTurnConfig>> result;
        for (auto c : servers) result.append(std::make_unique<RiceTurnConfig>(c));
        return result;
    };
    BLOCK
    auto check = [&](size_t n, const RiceAddress** addresses, RiceTurnConfig** configs) {
        assert(n == turnAddressValues.size());
        assert(n == turnConfigValues.size());
        Pairs actual;
        std::set<RiceTurnConfig*> owned;
        for (size_t i=0; i<n; ++i) {
            assert(RiceAddress::live.contains(addresses[i]));
            assert(configs[i] && owned.insert(configs[i]).second);
            for (auto& c : turnConfigs) assert(c.get() != configs[i]);
            actual.emplace(addresses[i]->id, configs[i]->id);
        }
        for (auto c : owned) delete c;
        assert(actual == expected);
    };
    check(ARGS;
}
int main() {
    run({}, {});
    run({{1,1,4}}, {{4,1},{14,1}});
    run({{1,1,4},{2,2,4},{3,2,6},{4,1,4},{5,1,6}},
        {{4,1},{14,1},{4,2},{6,3},{4,4},{14,4}});
    run({{1,1,6}}, {});
    assert(RiceAddress::live.empty());
}
"""
with tempfile.TemporaryDirectory() as directory:
    exe = Path(directory) / "pairs"
    subprocess.run(["c++", "-std=c++20", "-x", "c++", "-", "-o", exe],
                   input=fixture.replace("BLOCK", source[start:end]).replace("ARGS", args),
                   text=True, check=True)
    subprocess.run([exe], check=True)
