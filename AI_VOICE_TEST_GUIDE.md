# 🎤 AI Voice Testing Dashboard - User Guide

## 🚀 Quick Access

**Production URL:** `http://your-server-address/v1/test/ai-voice`

Replace `your-server-address` with your actual server domain/IP.

## ✨ Features

### 1. **Interactive Web Dashboard**
Beautiful HTML interface with:
- ✅ Configuration testing
- ✅ Individual call testing  
- ✅ Recent calls list with status
- ✅ One-click testing
- ✅ Automatic diagnosis
- ✅ Detailed logs and fixes

### 2. **Configuration Test**
Tests if AI is properly configured:
- AI provider setup
- Model availability
- Agent settings (auto-answer, voice, etc.)

### 3. **Call Testing**
For any call ID, checks:
- Call exists and details
- Agent was started
- AI generated responses (transcript)
- Message was taken
- Provides diagnosis and fix suggestions

### 4. **Recent Calls View**
Shows last 10 calls with:
- Call direction (incoming/outgoing)
- Current state
- Agent status (off/live/error)
- Transcript availability
- Quick test button

## 📋 How to Use

### Method 1: Web Dashboard (Recommended)

1. **Open in browser:**
   ```
   http://your-server/v1/test/ai-voice
   ```

2. **Test Configuration:**
   - Click "Run Configuration Test"
   - See if AI is properly set up

3. **View Recent Calls:**
   - Click "Load Recent Calls"
   - See all recent calls with agent status

4. **Test a Specific Call:**
   - Click "Test" button next to any call
   - OR enter Call ID manually and click "Test Call"

5. **Read Results:**
   - Green = All passed ✅
   - Red = Issue found ❌
   - See "Conclusion" for diagnosis
   - See "Suggested Fix" for solution

### Method 2: Direct API (For Scripts)

**Test Configuration:**
```bash
curl http://your-server/v1/test/ai-voice/config
```

**Test Specific Call:**
```bash
curl http://your-server/v1/test/ai-voice/call/CALL_ID_HERE
```

**List Recent Calls:**
```bash
curl http://your-server/v1/test/ai-voice/calls?limit=20
```

## 🔍 Understanding Test Results

### Test: "Call Exists"
- ✅ **Passed:** Call found in database
- ❌ **Failed:** Call ID not found - check if call ID is correct

### Test: "Agent Status"
- ✅ **Passed:** Agent started on call
- ❌ **Failed:** Agent never started
  - **Fix:** Enable auto-answer or manually trigger AI

### Test: "AI Generated Response"
- ✅ **Passed:** AI responded (visible in transcript)
- ❌ **Failed:** AI never generated response
  - **Fix:** Check Gemini connection and API key

### Test: "Message Taken"
- ✅ **Passed:** Message was saved
- ❌ **Failed:** No message (may be normal if call ongoing)

### Test: "AI Configuration"
- ✅ **Passed:** AI provider configured
- ❌ **Failed:** No AI provider setup
  - **Fix:** Configure AI in Settings

## 🐛 Common Issues & Fixes

### Issue 1: "AI Generated Response but No Audio"
**Symptoms:**
- Transcript shows AI responses ✅
- Agent status is "live" or "ended" ✅
- Caller didn't hear anything ❌

**What This Means:**
This is THE voice issue! AI is working but audio pipeline has problem.

**Check in Logs:**
1. Look for: `MediaLink onStart called`
2. Look for: `Gemini sent audio part`
3. Look for: `Frame NOT sent!`

**Root Cause:**
- MediaLink not receiving "start" message from phone
- Audio frames generated before connection ready
- Timing issue between Gemini and MediaLink

**Fix:**
Need to add buffering or improve timing coordination.

### Issue 2: "Agent Status: off"
**Symptoms:**
- Agent never started
- No transcript

**Fix:**
- Enable auto-answer in Settings
- Or manually trigger AI for the call

### Issue 3: "AI Configuration Failed"
**Symptoms:**
- No AI provider configured

**Fix:**
1. Go to Settings → AI Settings
2. Add Gemini API key
3. Select model
4. Save settings

### Issue 4: "Agent Status: error"
**Symptoms:**
- Agent started but failed

**Check:**
- Error message in test results
- Server logs for error details

**Common Causes:**
- Invalid API key
- Model not available
- Network issue
- Rate limit hit

## 📊 Test Result Fields

### Success Flag
- `true`: All tests passed
- `false`: At least one test failed

### Tests Array
Each test shows:
- `name`: What was tested
- `passed`: true/false
- `details`: Human-readable result
- `data`: Raw data (expandable)

### Conclusion
Automatic diagnosis of the issue.

### Fix
Suggested solution with detailed steps.

### Logs
All log messages from test execution.

## 🎯 For Debugging AI Voice Issue

### Step 1: Identify Problem Calls
```
1. Open dashboard
2. Click "Load Recent Calls"
3. Look for calls with:
   - Transcript lines > 0
   - "Has AI" badge = YES
   - But you know caller didn't hear anything
```

### Step 2: Test Problem Call
```
1. Click "Test" on that call
2. Look at test results
3. Check "Conclusion" section
```

### Step 3: Check Server Logs
```
1. Find the Call ID
2. Search server logs for:
   - "MediaLink onStart called"
   - "Gemini sent audio part"
   - "Frame NOT sent!"
3. Note the phoneLive and mediaIsLive values
```

### Step 4: Share Results
Share these with developer:
- Test results (copy from dashboard)
- Relevant log entries
- Call ID
- When the call happened

## 🔒 Security Notes

**This tool is READ-ONLY:**
- ✅ No data modification
- ✅ No call control
- ✅ No configuration changes
- ✅ Production-safe

**Access Control:**
- Currently public endpoint
- Add authentication if needed
- Logs contain call details (phone numbers)

## 📱 Mobile Access

Dashboard works on mobile browsers:
- Responsive design
- Touch-friendly buttons
- Readable on small screens

## 🆘 Troubleshooting Dashboard Itself

**Dashboard not loading?**
- Check server is running
- Check URL is correct
- Check port is open
- Try: `curl http://your-server/health`

**"agents is undefined" error?**
- Agent manager not initialized
- Check server startup logs

**No recent calls showing?**
- No calls in last period
- Check database connection
- Try specific call ID instead

## 📞 Example Workflow

```
1. User reports: "AI didn't speak on my call"

2. You open: http://server/v1/test/ai-voice

3. Click "Load Recent Calls"

4. Find user's call (by number or time)

5. Click "Test" button

6. See results:
   ✅ Call Exists
   ✅ Agent Status: ended
   ✅ AI Generated Response: "Namaste, DevsArun se..."
   ❌ Conclusion: "AI generated response but audio didn't reach caller"
   
7. Check suggested fix:
   "LIKELY ISSUE: Audio pipeline problem
    - Check if MediaLink received 'start' message
    - Check phoneLive and mediaIsLive in logs
    - Add buffering for audio frames"

8. Search server logs for that Call ID

9. Find: "Frame NOT sent! phoneLive=false, mediaIsLive=false"

10. BINGO! Found the problem - MediaLink not ready when audio sent

11. Apply fix: Add buffering logic
```

## 🎉 Success Indicators

**Everything Working:**
```
✅ Configuration Test: PASSED
✅ Call Test: PASSED
✅ AI Generated Response: PASSED
✅ Agent Status: live/ended
✅ No "Frame NOT sent!" in logs
```

**Voice Issue Present:**
```
✅ AI Generated Response: PASSED (transcript exists)
✅ Agent Status: live/ended
❌ Logs show: "Frame NOT sent!"
❌ Logs show: phoneLive=false or mediaIsLive=false
```

---

**Version:** 1.0  
**Created:** 2024-12-21  
**Author:** Kiro AI Assistant  
**Purpose:** Debug AI voice not playing issue in production
