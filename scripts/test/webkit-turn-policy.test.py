"""Exercise the prepared WebKit ICE policy at both candidate consumers."""
from pathlib import Path
import subprocess
import sys
import tempfile

agent = Path(sys.argv[1]) / "Source/WebCore/Modules/mediastream/gstreamer/GStreamerIceAgent.cpp"
source = agent.read_text()
start = source.index("if (priv->forceRelay &&")
end = source.index('GST_DEBUG_OBJECT(agent, "Notifying candidate', start)
notify = source.index("priv->onCandidate(", end)
added = source.index("webkitGstWebRTCIceStreamAddLocalGatheredCandidate(", notify)
body = source[start:end] + source[notify:source.index(";", added) + 1]
fixture = r"""
#include <cassert>
#define GST_DEBUG_OBJECT(...) ((void)0)
#define GST_WEBRTC_ICE(agent) nullptr
constexpr int RICE_CANDIDATE_TYPE_RELAYED = 3;
struct Agent {
    bool forceRelay;
    int onCandidateData = 0;
    void onCandidate(void*, int, int, int) { ++onCandidateData; }
};
struct Candidate { struct { struct { int candidate_type; } candidate; } gathered; };
struct Sdp { auto utf8() { return *this; } int data() { return 0; } };
void run(bool relayOnly, int type, int expected) {
    Agent state {relayOnly};
    auto priv = &state;
    int stream = 0, streamId = 1;
    Candidate candidate {{{type}}};
    Sdp strippedSdp;
    auto webkitGstWebRTCIceStreamAddLocalGatheredCandidate =
        [](int& count, const auto&) { ++count; };
    [&]() { BLOCK }();
    assert(state.onCandidateData == expected);
    assert(stream == expected);
}
int main() {
    for (int type : {0,1,2,3}) {
        run(false, type, 1);
        run(true, type, type == RICE_CANDIDATE_TYPE_RELAYED);
    }
}
"""
with tempfile.TemporaryDirectory() as directory:
    exe = Path(directory) / "policy"
    subprocess.run(["c++", "-std=c++20", "-include", "initializer_list", "-x", "c++", "-", "-o", exe],
                   input=fixture.replace("BLOCK", body), text=True, check=True)
    subprocess.run([exe], check=True)
assert source.count("rice_turn_config_set_anonymous_username(") == 1
assert "rice_turn_config_set_anonymous_username(config.get(), RICE_FEATURE_AUTO);" in source
