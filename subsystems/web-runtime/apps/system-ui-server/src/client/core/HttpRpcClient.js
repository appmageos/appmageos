// framework/client/core/HttpRpcClient.js

/**
 * A lightweight RPC client for making calls from a static site or external client
 * to the AppBuilder public /rpc HTTP endpoint. It automatically manages the session token.
 */
export class HttpRpcClient {
    constructor(config = {}) {
        this.log = (typeof window !== "undefined" && window.Logger) ? new window.Logger("HttpRpcClient") : console;
        this.serverUrl = config.serverUrl || '';
        this.rpcEndpoint = `${this.serverUrl}/rpc`;
        // Use the provided token name, or fallback for safety
        this.sessionTokenName = config.sessionTokenName || 'sessionToken'; 
        this.sessionToken = localStorage.getItem(this.sessionTokenName) || null;
        this.rpcIdCounter = 0;
    }

    /**
     * Calls a remote RPC method.
     * @param {string} method - The full RPC method name (e.g., 'StaticSiteRpc.subscribe').
     * @param {object} params - The parameters for the RPC method.
     * @param {object} [context={}] - Optional context to send with the request.
     * @returns {Promise<any>} The 'data' part of the successful response.
     * @throws {Error} Throws an error with the message from the server if the call fails.
     */
    async call(method, params = {}, context = {}) {
        const rpcId = ++this.rpcIdCounter;
        const headers = {
            'Content-Type': 'application/json',
        };

        // Always read the latest token from storage for each call
        this.sessionToken = localStorage.getItem(this.sessionTokenName);
        if (this.sessionToken) {
            headers['X-Session-Token'] = this.sessionToken;
        }

        try {
            const response = await fetch(this.rpcEndpoint, {
                method: 'POST',
                headers: headers,
                body: JSON.stringify({
                    id: rpcId,
                    method,
                    params,
                    context,
                }),
            });

            const responseBody = await response.json();

            // If the server sends back a new or updated session token, store it.
            if (responseBody.sessionToken) {
                this.sessionToken = responseBody.sessionToken;
                localStorage.setItem(this.sessionTokenName, this.sessionToken);
            }

            if (!response.ok || responseBody.error) {
                const errorMessage = responseBody.error?.message || `HTTP Error: ${response.status}`;
                this.log.error(`RPC Error (${method}):`, responseBody.error || response.statusText);
                throw new Error(errorMessage);
            }

            return responseBody.result;

        } catch (error) {
            this.log.error(`Network or parsing error during RPC call to ${method}:`, error);
            // Re-throw a generic error to the caller
            throw new Error('Could not connect to the server. Please try again later.');
        }
    }
}