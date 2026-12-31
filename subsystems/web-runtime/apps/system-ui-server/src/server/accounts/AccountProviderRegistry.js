import GoogleProvider from "./providers/GoogleProvider.js";
import MicrosoftProvider from "./providers/MicrosoftProvider.js";
import NextcloudProvider from "./providers/NextcloudProvider.js";
import ImapSmtpProvider from "./providers/ImapSmtpProvider.js";
import CalDavCardDavProvider from "./providers/CalDavCardDavProvider.js";
import SignalBridgeProvider from "./providers/SignalBridgeProvider.js";
import TelegramBridgeProvider from "./providers/TelegramBridgeProvider.js";
import WhatsAppProvider from "./providers/WhatsAppProvider.js";
import SipVoipProvider from "./providers/SipVoipProvider.js";
import OpenAiProvider from "./providers/OpenAiProvider.js";
import AnthropicProvider from "./providers/AnthropicProvider.js";
import GeminiProvider from "./providers/GeminiProvider.js";
import DeepgramProvider from "./providers/DeepgramProvider.js";
import GroqProvider from "./providers/GroqProvider.js";
import OpenRouterProvider from "./providers/OpenRouterProvider.js";
import ElevenLabsProvider from "./providers/ElevenLabsProvider.js";
import S3StorageProvider from "./providers/S3StorageProvider.js";
import DeepSeekProvider from "./providers/DeepSeekProvider.js";
import BackblazeB2Provider from "./providers/BackblazeB2Provider.js";
import ClaudeCodeProvider from "./providers/ClaudeCodeProvider.js";
import CodexProvider from "./providers/CodexProvider.js";
import AntigravityProvider from "./providers/AntigravityProvider.js";

/** { available, unavailableReason: { code, text } | null } of a provider. */
export function availability(provider) {
  const reason = provider?.unavailableReason?.() || null;
  return { available: !reason, unavailableReason: reason };
}

export class AccountProviderRegistry {
  constructor() {
    this._providers = new Map();
    this._categories = [
      { id: "email_productivity", label: "Email & Productivity Suites", icon: "bi bi-envelope-paper-fill" },
      { id: "messaging_chat", label: "Instant Messaging & Chat", icon: "bi bi-chat-dots-fill" },
      { id: "voip_telephony", label: "VoIP & Telephony", icon: "bi bi-telephone-fill" },
      { id: "ai_providers", label: "AI & Machine Learning Providers", icon: "bi bi-stars" },
      { id: "cloud_storage", label: "Cloud Object Storage", icon: "bi bi-bucket-fill" },
      { id: "developer_tools", label: "Developer Tools & CLI Sessions", icon: "bi bi-terminal-fill" },
      { id: "standard_protocols", label: "Standard Protocols (IMAP / CalDAV)", icon: "bi bi-hdd-network-fill" }
    ];
    this._registerDefaults();
  }

  _registerDefaults() {
    const defaults = [
      GoogleProvider,
      MicrosoftProvider,
      NextcloudProvider,
      ImapSmtpProvider,
      CalDavCardDavProvider,
      SignalBridgeProvider,
      TelegramBridgeProvider,
      WhatsAppProvider,
      SipVoipProvider,
      OpenAiProvider,
      AnthropicProvider,
      GeminiProvider,
      DeepSeekProvider,
      DeepgramProvider,
      GroqProvider,
      OpenRouterProvider,
      ElevenLabsProvider,
      S3StorageProvider,
      BackblazeB2Provider,
      ClaudeCodeProvider,
      CodexProvider,
      AntigravityProvider
    ];
    for (const ProviderClass of defaults) {
      this.registerProvider(ProviderClass);
    }
  }

  registerProvider(ProviderClass) {
    if (!ProviderClass?.id) throw new Error("Provider class must have a static 'id'");
    const instance = new ProviderClass();
    this._providers.set(ProviderClass.id, {
      Class: ProviderClass,
      instance,
      id: ProviderClass.id,
      name: ProviderClass.name,
      icon: ProviderClass.icon,
      category: ProviderClass.category,
      supportedServices: ProviderClass.supportedServices || [],
      authMode: ProviderClass.authMode || ProviderClass.authType || "credentials",
      authType: ProviderClass.authMode || ProviderClass.authType || "credentials",
      capabilities: ProviderClass.capabilities || []
    });
  }

  getProvider(providerId) {
    return this._providers.get(providerId)?.instance || null;
  }

  getProviderClass(providerId) {
    return this._providers.get(providerId)?.Class || null;
  }

  hasProvider(providerId) {
    return this._providers.has(providerId);
  }

  getCategories() {
    return this._categories;
  }

  /**
   * The services a person can connect. One that brings nothing yet (`static offered = false`) is known, but not offered; one that is
   * ready but can't be signed in to yet has available: false and the reason (BaseAccountProvider.unavailableReason).
   */
  listProviders(filter = {}) {
    let list = Array.from(this._providers.values()).filter(p => p.Class.offered !== false).map(p => ({
      id: p.id,
      name: p.name,
      icon: p.icon,
      category: p.category,
      supportedServices: p.supportedServices,
      authMode: p.authMode,
      authType: p.authType,
      capabilities: p.capabilities,
      authSpec: p.instance.getAuthSpec(),
      signInNote: p.instance.signInNote?.() || null,
      ...availability(p.instance)
    }));

    if (filter.category) {
      list = list.filter(p => p.category === filter.category);
    }
    if (filter.service) {
      list = list.filter(p => p.supportedServices.includes(filter.service));
    }
    if (filter.authMode) {
      list = list.filter(p => p.authMode === filter.authMode);
    }
    if (filter.capability) {
      list = list.filter(p => p.capabilities.includes(filter.capability));
    }
    return list;
  }
}

export const accountProviderRegistry = new AccountProviderRegistry();
