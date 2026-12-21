/**
 * AI Voice Testing Module
 * 
 * Production-safe testing for AI voice issues.
 * Access: GET /v1/test/ai-voice?callId=<callId>
 */

import type { AgentManager } from "./agent/agent-manager.js";
import type { StateStore } from "./state.js";
import type { Request, Response } from "express";

interface TestResult {
  success: boolean;
  timestamp: string;
  callId?: string;
  tests: {
    name: string;
    passed: boolean;
    details: string;
    data?: any;
  }[];
  logs: string[];
  conclusion?: string;
  fix?: string;
}

export class AIVoiceTester {
  private logs: string[] = [];

  constructor(
    private readonly agentManager: AgentManager,
    private readonly state: StateStore
  ) {}

  private log(message: string): void {
    const timestamp = new Date().toISOString();
    this.logs.push(`[${timestamp}] ${message}`);
    console.log(`[AI-VOICE-TEST] ${message}`);
  }

  /**
   * Test AI voice for a specific call
   */
  async testCall(callId: string): Promise<TestResult> {
    this.log(`Starting AI voice test for call ${callId}`);
    
    const result: TestResult = {
      success: false,
      timestamp: new Date().toISOString(),
      callId,
      tests: [],
      logs: [],
    };

    try {
      // Test 1: Check if call exists
      const call = this.state.getCall(callId);
      result.tests.push({
        name: "Call Exists",
        passed: !!call,
        details: call ? `Call found: ${call.direction} ${call.state}` : "Call not found in state",
        data: call ? {
          id: call.id,
          direction: call.direction,
          state: call.state,
          remoteNumber: call.remoteNumber,
          answeredAt: call.answeredAt,
        } : null,
      });

      if (!call) {
        result.conclusion = "Call not found. Cannot test.";
        result.logs = this.logs;
        return result;
      }

      // Test 2: Check agent info
      const agentInfo = this.agentManager.info(callId);
      result.tests.push({
        name: "Agent Status",
        passed: agentInfo.status !== "off",
        details: `Status: ${agentInfo.status}, Engine: ${agentInfo.engine || "none"}`,
        data: {
          status: agentInfo.status,
          engine: agentInfo.engine,
          requested: agentInfo.requested,
          callback: agentInfo.callback,
          error: agentInfo.error,
        },
      });

      // Test 3: Check transcript
      const transcript = this.agentManager.transcript(callId);
      const hasAgentResponse = transcript.some(t => t.role === "agent");
      result.tests.push({
        name: "AI Generated Response",
        passed: hasAgentResponse,
        details: hasAgentResponse 
          ? `Found ${transcript.filter(t => t.role === "agent").length} AI responses in transcript`
          : "No AI responses in transcript",
        data: {
          totalLines: transcript.length,
          agentLines: transcript.filter(t => t.role === "agent").length,
          callerLines: transcript.filter(t => t.role === "caller").length,
          transcript: transcript.map(t => ({
            role: t.role,
            text: t.text.substring(0, 100), // First 100 chars only
            at: t.at,
          })),
        },
      });

      // Test 4: Check message
      const message = this.agentManager.getMessage(callId);
      result.tests.push({
        name: "Message Taken",
        passed: !!message,
        details: message ? "Message was saved" : "No message saved",
        data: message,
      });

      // Test 5: Configuration check
      const configured = this.agentManager.configured;
      const model = this.agentManager.model;
      result.tests.push({
        name: "AI Configuration",
        passed: configured,
        details: configured ? `Configured with model: ${model}` : "AI not configured",
        data: { configured, model },
      });

      // Analyze results
      result.success = result.tests.every(t => t.passed);
      
      // Generate conclusion
      if (!result.success) {
        const failedTests = result.tests.filter(t => !t.passed);
        result.conclusion = this.analyzeFailures(failedTests, transcript, agentInfo);
        result.fix = this.suggestFix(failedTests, transcript, agentInfo);
      } else {
        result.conclusion = "All tests passed! AI voice should be working.";
      }

    } catch (error) {
      this.log(`Error during test: ${error instanceof Error ? error.message : String(error)}`);
      result.tests.push({
        name: "Test Execution",
        passed: false,
        details: `Error: ${error instanceof Error ? error.message : String(error)}`,
      });
      result.conclusion = "Test failed with error";
    }

    result.logs = this.logs;
    return result;
  }

  /**
   * Test current agent configuration
   */
  async testConfiguration(): Promise<TestResult> {
    this.log("Testing AI voice configuration");
    
    const result: TestResult = {
      success: false,
      timestamp: new Date().toISOString(),
      tests: [],
      logs: [],
    };

    try {
      // Test 1: Check if AI is configured
      const configured = this.agentManager.configured;
      result.tests.push({
        name: "AI Configured",
        passed: configured,
        details: configured ? "AI provider is configured" : "No AI provider configured",
        data: { configured },
      });

      // Test 2: Check model
      const model = this.agentManager.model;
      result.tests.push({
        name: "Model Available",
        passed: !!model,
        details: model ? `Model: ${model}` : "No model specified",
        data: { model },
      });

      // Test 3: Check settings
      const settings = this.agentManager.settings;
      result.tests.push({
        name: "Agent Settings",
        passed: !!settings.ownerName,
        details: `Auto-answer: ${settings.autoAnswer}, Mode: ${settings.mode}`,
        data: {
          autoAnswer: settings.autoAnswer,
          ownerName: settings.ownerName,
          mode: settings.mode,
          voice: settings.voice,
          businessName: settings.businessName,
        },
      });

      result.success = result.tests.every(t => t.passed);
      
      if (!result.success) {
        result.conclusion = "Configuration incomplete. Check failed tests.";
        result.fix = "Configure AI provider in Settings → AI Settings";
      } else {
        result.conclusion = "Configuration looks good!";
      }

    } catch (error) {
      this.log(`Error during config test: ${error instanceof Error ? error.message : String(error)}`);
      result.tests.push({
        name: "Test Execution",
        passed: false,
        details: `Error: ${error instanceof Error ? error.message : String(error)}`,
      });
    }

    result.logs = this.logs;
    return result;
  }

  /**
   * List recent calls for testing
   */
  async listRecentCalls(limit = 10): Promise<any> {
    this.log(`Listing ${limit} recent calls`);
    
    const calls = this.state.listCalls({ limit });
    
    return {
      timestamp: new Date().toISOString(),
      count: calls.length,
      calls: calls.map(call => {
        const agentInfo = this.agentManager.info(call.id);
        const transcript = this.agentManager.transcript(call.id);
        
        return {
          id: call.id,
          direction: call.direction,
          state: call.state,
          remoteNumber: call.remoteNumber,
          createdAt: call.createdAt,
          answeredAt: call.answeredAt,
          endedAt: call.endedAt,
          agent: {
            status: agentInfo.status,
            engine: agentInfo.engine,
            hasTranscript: transcript.length > 0,
            transcriptLines: transcript.length,
            hasAgentResponse: transcript.some(t => t.role === "agent"),
          },
        };
      }),
    };
  }

  private analyzeFailures(
    failedTests: TestResult["tests"],
    transcript: any[],
    agentInfo: any
  ): string {
    // Check if AI is not configured
    if (failedTests.some(t => t.name === "AI Configuration" && !t.passed)) {
      return "AI is not configured. Set up AI provider in Settings.";
    }

    // Check if agent never started
    if (agentInfo.status === "off") {
      return "Agent never started on this call. Check if auto-answer is enabled or manually trigger AI.";
    }

    // Check if agent had error
    if (agentInfo.status === "error") {
      return `Agent failed with error: ${agentInfo.error || "Unknown error"}`;
    }

    // Check if AI generated response but caller might not have heard
    const hasAgentResponse = transcript.some(t => t.role === "agent");
    if (hasAgentResponse && agentInfo.status === "live") {
      return "AI generated response (visible in transcript) but audio may not have reached caller. This is the VOICE ISSUE we're debugging!";
    }

    if (hasAgentResponse && agentInfo.status === "ended") {
      return "AI generated response but call has ended. Need to check if audio played during call.";
    }

    return "Could not determine root cause from available data.";
  }

  private suggestFix(
    failedTests: TestResult["tests"],
    transcript: any[],
    agentInfo: any
  ): string {
    // If AI generated text but no audio was heard
    const hasAgentResponse = transcript.some(t => t.role === "agent");
    if (hasAgentResponse && agentInfo.status !== "off") {
      return `
LIKELY ISSUE: Audio pipeline problem - Gemini generates text but audio doesn't reach caller.

DEBUGGING NEEDED:
1. Check server logs for this call ID
2. Look for these log entries:
   - "MediaLink onStart called" (should appear)
   - "Gemini sent audio part" (should appear)
   - "Frame NOT sent!" (indicates problem)
3. Check phoneLive and mediaIsLive values in logs

POSSIBLE CAUSES:
- MediaLink not receiving "start" message from phone
- WebSocket connection timing issue
- Phone audio helper not running properly
- Audio frames being generated before connection is ready

FIX OPTIONS:
- Add buffering for audio frames (store until connection ready)
- Add retry logic for audio sending
- Improve timing coordination between Gemini and MediaLink
      `.trim();
    }

    if (failedTests.some(t => t.name === "AI Configuration")) {
      return "Configure AI provider with valid API key in Settings.";
    }

    return "No specific fix suggestion available. Review failed tests for details.";
  }
}

/**
 * Express route handler
 */
export function createTestRoutes(agentManager: AgentManager, state: StateStore) {
  const tester = new AIVoiceTester(agentManager, state);

  return {
    // Test specific call
    testCall: async (req: Request, res: Response) => {
      const { callId } = req.params;
      
      if (!callId || typeof callId !== 'string') {
        return res.status(400).json({ error: "callId is required" });
      }

      const result = await tester.testCall(callId);
      res.json(result);
    },

    // Test configuration
    testConfig: async (req: Request, res: Response) => {
      const result = await tester.testConfiguration();
      res.json(result);
    },

    // List recent calls
    listCalls: async (req: Request, res: Response) => {
      const limitParam = req.query.limit;
      const limit = typeof limitParam === 'string' ? parseInt(limitParam) : 10;
      const result = await tester.listRecentCalls(isNaN(limit) ? 10 : limit);
      res.json(result);
    },

    // Combined test page (HTML)
    testPage: async (req: Request, res: Response) => {
      const html = `
<!DOCTYPE html>
<html>
<head>
  <title>AI Voice Test Dashboard</title>
  <style>
    body { font-family: Arial, sans-serif; max-width: 1200px; margin: 20px auto; padding: 0 20px; }
    h1 { color: #333; }
    .section { margin: 20px 0; padding: 20px; border: 1px solid #ddd; border-radius: 5px; }
    .success { background: #d4edda; border-color: #c3e6cb; }
    .failure { background: #f8d7da; border-color: #f5c6cb; }
    .test { margin: 10px 0; padding: 10px; background: #f8f9fa; border-radius: 3px; }
    .test.passed { border-left: 4px solid #28a745; }
    .test.failed { border-left: 4px solid #dc3545; }
    button { padding: 10px 20px; margin: 5px; cursor: pointer; background: #007bff; color: white; border: none; border-radius: 3px; }
    button:hover { background: #0056b3; }
    input { padding: 8px; margin: 5px; width: 300px; border: 1px solid #ddd; border-radius: 3px; }
    pre { background: #f8f9fa; padding: 10px; border-radius: 3px; overflow-x: auto; white-space: pre-wrap; }
    .logs { max-height: 300px; overflow-y: auto; }
    table { width: 100%; border-collapse: collapse; margin: 10px 0; }
    th, td { padding: 8px; text-align: left; border-bottom: 1px solid #ddd; }
    th { background: #f8f9fa; }
    .status-off { color: #6c757d; }
    .status-live { color: #28a745; font-weight: bold; }
    .status-error { color: #dc3545; font-weight: bold; }
    .badge { padding: 2px 8px; border-radius: 3px; font-size: 12px; }
    .badge-yes { background: #d4edda; color: #155724; }
    .badge-no { background: #f8d7da; color: #721c24; }
  </style>
</head>
<body>
  <h1>🎤 AI Voice Test Dashboard</h1>
  
  <div class="section">
    <h2>Test Configuration</h2>
    <button onclick="testConfiguration()">Run Configuration Test</button>
    <div id="configResult"></div>
  </div>

  <div class="section">
    <h2>Test Specific Call</h2>
    <input type="text" id="callIdInput" placeholder="Enter Call ID" />
    <button onclick="testCall()">Test Call</button>
    <div id="callResult"></div>
  </div>

  <div class="section">
    <h2>Recent Calls</h2>
    <button onclick="listCalls()">Load Recent Calls</button>
    <div id="callsList"></div>
  </div>

  <script>
    async function testConfiguration() {
      const resultDiv = document.getElementById('configResult');
      resultDiv.innerHTML = '<p>Testing...</p>';
      
      try {
        const response = await fetch('/v1/test/ai-voice/config');
        const result = await response.json();
        
        resultDiv.innerHTML = renderTestResult(result);
      } catch (error) {
        resultDiv.innerHTML = '<p style="color: red;">Error: ' + error.message + '</p>';
      }
    }

    async function testCall() {
      const callId = document.getElementById('callIdInput').value.trim();
      if (!callId) {
        alert('Please enter a Call ID');
        return;
      }

      const resultDiv = document.getElementById('callResult');
      resultDiv.innerHTML = '<p>Testing call ' + callId + '...</p>';
      
      try {
        const response = await fetch('/v1/test/ai-voice/call/' + callId);
        const result = await response.json();
        
        resultDiv.innerHTML = renderTestResult(result);
      } catch (error) {
        resultDiv.innerHTML = '<p style="color: red;">Error: ' + error.message + '</p>';
      }
    }

    async function listCalls() {
      const listDiv = document.getElementById('callsList');
      listDiv.innerHTML = '<p>Loading...</p>';
      
      try {
        const response = await fetch('/v1/test/ai-voice/calls');
        const result = await response.json();
        
        let html = '<h3>Recent ' + result.count + ' calls</h3>';
        html += '<table><thead><tr><th>Call ID</th><th>Direction</th><th>State</th><th>Number</th><th>Agent</th><th>Transcript</th><th>Action</th></tr></thead><tbody>';
        
        result.calls.forEach(call => {
          const statusClass = 'status-' + call.agent.status;
          const transcriptBadge = call.agent.hasAgentResponse 
            ? '<span class="badge badge-yes">Has AI</span>' 
            : '<span class="badge badge-no">No AI</span>';
          
          html += '<tr>';
          html += '<td><code>' + call.id.substring(0, 8) + '</code></td>';
          html += '<td>' + call.direction + '</td>';
          html += '<td>' + call.state + '</td>';
          html += '<td>' + call.remoteNumber + '</td>';
          html += '<td class="' + statusClass + '">' + call.agent.status + '</td>';
          html += '<td>' + call.agent.transcriptLines + ' lines ' + transcriptBadge + '</td>';
          html += '<td><button onclick="document.getElementById(\\'callIdInput\\').value=\\'' + call.id + '\\'; testCall();">Test</button></td>';
          html += '</tr>';
        });
        
        html += '</tbody></table>';
        listDiv.innerHTML = html;
      } catch (error) {
        listDiv.innerHTML = '<p style="color: red;">Error: ' + error.message + '</p>';
      }
    }

    function renderTestResult(result) {
      let html = '<div class="' + (result.success ? 'success' : 'failure') + '" style="margin-top: 15px; padding: 15px; border-radius: 5px;">';
      html += '<h3>' + (result.success ? '✅ All Tests Passed' : '❌ Some Tests Failed') + '</h3>';
      html += '<p><strong>Timestamp:</strong> ' + result.timestamp + '</p>';
      if (result.callId) {
        html += '<p><strong>Call ID:</strong> <code>' + result.callId + '</code></p>';
      }
      
      html += '<h4>Tests:</h4>';
      result.tests.forEach(test => {
        html += '<div class="test ' + (test.passed ? 'passed' : 'failed') + '">';
        html += '<strong>' + (test.passed ? '✅' : '❌') + ' ' + test.name + '</strong><br>';
        html += test.details;
        if (test.data && Object.keys(test.data).length > 0) {
          html += '<details style="margin-top: 5px;"><summary>Show Data</summary>';
          html += '<pre>' + JSON.stringify(test.data, null, 2) + '</pre></details>';
        }
        html += '</div>';
      });
      
      if (result.conclusion) {
        html += '<h4>Conclusion:</h4><p>' + result.conclusion + '</p>';
      }
      
      if (result.fix) {
        html += '<h4>🔧 Suggested Fix:</h4><pre>' + result.fix + '</pre>';
      }
      
      if (result.logs && result.logs.length > 0) {
        html += '<details><summary>Show Logs (' + result.logs.length + ')</summary>';
        html += '<div class="logs"><pre>' + result.logs.join('\\n') + '</pre></div></details>';
      }
      
      html += '</div>';
      return html;
    }

    // Auto-load recent calls on page load
    window.onload = () => {
      listCalls();
    };
  </script>
</body>
</html>
      `;
      
      res.send(html);
    },
  };
}
