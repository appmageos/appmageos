import { BaseAccountProvider } from "../BaseAccountProvider.js";
import { isExplicitRejection } from "../accountFailure.js";

export default class SipVoipProvider extends BaseAccountProvider {
  static id = "sip-voip";
  static name = "SIP / VoIP Telephony";
  static icon = "bi bi-telephone-fill";
  static category = "voip_telephony";
  static supportedServices = ["voip"];
  static authMode = "credentials";
  static authType = "credentials";
  static capabilities = ["voip"];

  static presets = [
    {
      id: "custom",
      name: "Custom / Generic SIP PBX",
      icon: "bi bi-telephone-fill",
      description: "Standard SIP 2.0 registration for Asterisk, FreePBX, 3CX, Cisco, FreeSWITCH, or private PBX.",
      defaults: {
        server: "",
        port: 5061,
        transport: "TLS",
        dtmfMode: "auto"
      },
      placeholders: {
        server: "pbx.example.com",
        username: "1001",
        password: "••••••••",
        callerIdNumber: "+12125551234",
        callerIdDisplayName: "Office Extension 1001"
      },
      guide: "Enter your PBX server domain or IP, extension number, and SIP password provided by your phone system administrator."
    },
    {
      id: "twilio",
      name: "Twilio",
      icon: "bi bi-telephone-outbound-fill",
      description: "Twilio Elastic SIP Trunking or Programmable Voice SIP Domain with Credential Lists.",
      defaults: {
        server: "",
        port: 5061,
        transport: "TLS",
        dtmfMode: "rtpevent",
        mediaEncryption: "auto"
      },
      placeholders: {
        server: "your-subdomain.sip.twilio.com",
        username: "credential_username",
        password: "••••••••",
        callerIdNumber: "+12025550199",
        callerIdDisplayName: "Twilio Line"
      },
      guide: "In Twilio Console &gt; Voice &gt; SIP Domains, configure your SIP Domain (e.g. <code>mytrunk.sip.twilio.com</code>) with a Credential List. Use your verified Twilio phone number for Outbound Caller ID."
    },
    {
      id: "telnyx",
      name: "Telnyx",
      icon: "bi bi-reception-4",
      description: "Telnyx SIP Trunking with credential-based authentication and global low-latency edge routing.",
      defaults: {
        server: "sip.telnyx.com",
        port: 5061,
        transport: "TLS",
        dtmfMode: "rtpevent",
        natTraversal: "auto"
      },
      placeholders: {
        server: "sip.telnyx.com",
        username: "SIP Connection Username",
        password: "••••••••",
        callerIdNumber: "+12025550144",
        callerIdDisplayName: "Telnyx Trunk"
      },
      guide: "In Telnyx Portal &gt; Voice &gt; SIP Connections, create a Connection with 'Credentials' authentication. Enter your SIP username, password, and your assigned Telnyx DID in E.164 (+1...)."
    },
    {
      id: "flowroute",
      name: "Flowroute",
      icon: "bi bi-arrow-left-right",
      description: "Flowroute SIP Trunking with direct tech prefix routing and carrier interconnect.",
      defaults: {
        server: "sip.flowroute.com",
        port: 5060,
        transport: "UDP",
        dtmfMode: "rtpevent"
      },
      placeholders: {
        server: "sip.flowroute.com",
        username: "Tech Prefix / Account Username",
        password: "••••••••",
        callerIdNumber: "+12025550188",
        callerIdDisplayName: "Flowroute Line"
      },
      guide: "In Flowroute Manage &gt; Interconnection &gt; SIP Credentials, find your SIP username and secret. Enter your verified Flowroute DID for Caller ID."
    },
    {
      id: "voipms",
      name: "VoIP.ms",
      icon: "bi bi-globe",
      description: "VoIP.ms cloud PBX & SIP termination with selectable POP servers.",
      defaults: {
        server: "atlanta.voip.ms",
        port: 5060,
        transport: "UDP",
        dtmfMode: "rtpevent"
      },
      placeholders: {
        server: "atlanta.voip.ms",
        username: "100000_subaccount",
        password: "••••••••",
        callerIdNumber: "+12025550177",
        callerIdDisplayName: "VoIP.ms Account"
      },
      guide: "Use your 6-digit VoIP.ms main account or sub-account username and password. You can choose any regional server (e.g. <code>newyork.voip.ms</code>, <code>chicago.voip.ms</code>, <code>london.voip.ms</code>)."
    },
    {
      id: "plivo",
      name: "Plivo",
      icon: "bi bi-phone-vibrate",
      description: "Plivo SIP Endpoints for programmable voice applications and numbers.",
      defaults: {
        server: "phone.plivo.com",
        port: 5060,
        transport: "UDP",
        dtmfMode: "rtpevent"
      },
      placeholders: {
        server: "phone.plivo.com",
        username: "plivo_endpoint_username",
        password: "••••••••",
        callerIdNumber: "+12025550166",
        callerIdDisplayName: "Plivo Endpoint"
      },
      guide: "In Plivo Console &gt; Voice &gt; Endpoints, create a SIP endpoint and enter its username and password."
    }
  ];

  getAuthSpec() {
    return {
      type: "form_fields",
      presets: SipVoipProvider.presets,
      // Bare minimum mandatory / primary fields:
      fields: [
        { name: "server", label: "SIP Server / PBX Domain", type: "text", placeholder: "pbx.example.com", required: true, help: "Domain name or IP address of your SIP server / registrar." },
        { name: "username", label: "Extension / Username", type: "text", placeholder: "1001", required: true, help: "Your SIP extension or credential username." },
        { name: "password", label: "SIP Secret / Password", type: "password", placeholder: "••••••••", required: true, help: "Your SIP password or secret token." },
        { name: "port", label: "SIP Port", type: "number", default: 5060, required: false, help: "Default 5060 (UDP/TCP) or 5061 (TLS)." },
        { name: "callerIdNumber", label: "Outbound Caller ID Number", type: "tel", placeholder: "+12125551234", required: false, help: "Must use E.164 international format (e.g. +12125551234)." },
        { name: "callerIdDisplayName", label: "Caller ID Display Name", type: "text", placeholder: "John Doe", required: false, help: "Name presented on outbound call displays." }
      ],
      // Structured advanced settings groups:
      advancedGroups: [
        {
          id: "transport_network",
          title: "Network & Transport",
          icon: "bi bi-hdd-network",
          fields: [
            { name: "transport", label: "Transport Protocol", type: "select", options: ["Auto", "TLS", "TCP", "UDP"], default: "TLS", help: "Signaling transport layer. TLS is strongly recommended." },
            { name: "outboundProxy", label: "Outbound Proxy", type: "text", placeholder: "sip:proxy.example.com;transport=tcp", required: false, help: "Optional SIP proxy to route all signaling through." },
            { name: "dtmfMode", label: "DTMF Signaling", type: "select", options: ["auto", "rtpevent", "info"], default: "auto", help: "Touch-tone transmission method (RFC 2833 / rtpevent recommended for trunks)." }
          ]
        },
        {
          id: "auth_identity",
          title: "Authentication & Identity",
          icon: "bi bi-person-badge",
          fields: [
            { name: "authUsername", label: "Auth Username (optional)", type: "text", placeholder: "If different from Extension/Username", required: false, help: "Digest authentication identity if distinct from username." },
            { name: "sipAddress", label: "Custom SIP Address / AOR", type: "text", placeholder: "sip:1001@pbx.example.com", required: false, help: "Explicit Address of Record if custom format is required." },
            { name: "registrar", label: "Dedicated Registrar Server", type: "text", placeholder: "sip:registrar.example.com", required: false, help: "Separate SIP registrar URI if distinct from main server." }
          ]
        },
        {
          id: "nat_media",
          title: "NAT Traversal & Media Routing",
          icon: "bi bi-router",
          fields: [
            { name: "natTraversal", label: "NAT Traversal Mode", type: "select", options: ["auto", "ice", "stun", "turn", "none"], default: "auto" },
            { name: "stunServer", label: "STUN Server", type: "text", placeholder: "stun:stun.l.google.com:19302", required: false },
            { name: "turnServer", label: "TURN Server", type: "text", placeholder: "turn:turn.example.com:3478", required: false },
            { name: "turnUsername", label: "TURN Username", type: "text", required: false },
            { name: "turnPassword", label: "TURN Password", type: "password", required: false }
          ]
        },
        {
          id: "security_tls",
          title: "Security & Encryption",
          icon: "bi bi-shield-lock",
          fields: [
            { name: "mediaEncryption", label: "Media Encryption (SRTP / DTLS)", type: "select", options: ["auto", "srtp", "srtp-mand", "dtls-srtp", "none"], default: "auto" },
            { name: "tlsVerify", label: "Verify TLS Server Certificate", type: "checkbox", default: true },
            { name: "customCa", label: "Custom CA Certificate (PEM)", type: "textarea", placeholder: "-----BEGIN CERTIFICATE-----\n...", required: false }
          ]
        },
        {
          id: "ai_agent",
          title: "AI Voice Agent Integration",
          icon: "bi bi-stars",
          fields: [
            { name: "agentAccess", label: "Allow AI agents to place calls on this line", type: "checkbox", default: false },
            { name: "agentIncomingPolicy", label: "Agent incoming-call policy", type: "select", options: ["human", "manual-agent", "agent-if-unanswered", "agent-auto"], default: "human" },
            { name: "defaultAgentId", label: "Default Voice Agent ID", type: "text", placeholder: "e.g. reception-assistant", required: false }
          ]
        },
        {
          id: "voicemail_routing",
          title: "Voicemail & Call Policy",
          icon: "bi bi-voicemail",
          fields: [
            { name: "voicemailEnabled", label: "Enable Voicemail for this line", type: "checkbox", default: false },
            { name: "voicemailTarget", label: "Mailbox Number / SIP URI", type: "text", placeholder: "*97 or sip:voicemail@example.com", required: false },
            { name: "unansweredPolicy", label: "Unanswered Call Policy", type: "select", options: ["missed", "voicemail"], default: "missed" },
            { name: "ringTimeoutSeconds", label: "Ring Timeout (seconds)", type: "number", default: 30 }
          ]
        }
      ]
    };
  }

  async validateCredentials(payload) {
    if (!payload?.server || !payload?.username || !payload?.password) {
      throw new Error("Missing required SIP connection details");
    }
    if (payload.callerIdNumber && !/^\+[1-9]\d{6,14}$/.test(String(payload.callerIdNumber).trim())) {
      throw new Error("Outbound caller ID must use E.164 format, for example +12125551234");
    }
    return true;
  }

  async verifyConnection(account, credentials) {
    const creds = credentials || {};
    const server = creds.server || account?.config?.server;
    const transport = String(creds.transport || account?.config?.transport || "TLS").toUpperCase();
    const useTls = transport === "TLS" || transport === "WSS";
    const configuredPort = Number(creds.port || account?.config?.port || 0);
    // Briefly persisted TLS + 5060 from the generic/Plivo presets.
    // Treat that exact contradictory default as the standard TLS endpoint so
    // existing accounts heal without requiring users to recreate them.
    const port = useTls && configuredPort === 5060 ? 5061 : (configuredPort || (useTls ? 5061 : 5060));

    if (!server || !creds.username || !creds.password) {
      return {
        healthy: false,
        status: "action_required",
        message: "Missing SIP server domain or credentials",
        services: { voip: { healthy: false, status: "action_required" } },
        latencyMs: 0
      };
    }

    const startTime = Date.now();
    try {
      await this._probeSocket(server, port, useTls);
      const latencyMs = Date.now() - startTime;
      return {
        healthy: true,
        status: "connected",
        user: `${creds.username}@${server}`,
        services: {
          voip: { healthy: true, status: "connected", lastChecked: new Date().toISOString() }
        },
        latencyMs
      };
    } catch (err) {
        // No answer at all is not an account failure (First-Run spec §2 rule 6): only
        // the provider rejecting the credentials marks the account; the caller keeps it as is.
        if (!isExplicitRejection(err)) throw err;
      return {
        healthy: false,
        status: "action_required",
        message: `SIP server probe failed (${server}:${port}): ${err.message}`,
        services: {
          voip: { healthy: false, status: "action_required", error: err.message }
        },
        latencyMs: Date.now() - startTime
      };
    }
  }

  async _probeSocket(host, port, useTls = true) {
    const net = await import("net");
    const tls = await import("tls");

    return new Promise((resolve, reject) => {
      let socket;
      const timeout = 6000;
      let timer = setTimeout(() => {
        if (socket) socket.destroy();
        reject(new Error("Connection timed out"));
      }, timeout);

      const onConnect = () => {
        clearTimeout(timer);
        if (socket) socket.end();
        resolve(true);
      };

      try {
        if (useTls) {
          socket = tls.default.connect({ host, port, timeout, servername: host, rejectUnauthorized: true }, onConnect);
        } else {
          socket = net.default.createConnection({ host, port, timeout }, onConnect);
        }
        socket.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      } catch (err) {
        clearTimeout(timer);
        reject(err);
      }
    });
  }
}
