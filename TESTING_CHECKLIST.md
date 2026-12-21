# Testing Checklist - AI Voice Fix

## Quick Test (5 minutes)

### Setup
1. Deploy the fix to a test environment
2. Ensure logging level is set to capture console.log messages
3. Have a test phone ready to make/receive calls

### Test Case 1: Incoming Call - Fast Connection
**Expected**: AI voice plays immediately without buffering

1. ✅ Place a call to the AI assistant
2. ✅ Wait for it to answer
3. ✅ Verify you hear the greeting immediately
4. ✅ Check logs for:
   - `Gemini Live setup complete`
   - `Gemini sent audio chunk`
   - **Should NOT see**: `flushing N buffered audio frames` (connection was fast enough)

### Test Case 2: Incoming Call - Verify Transcript
**Expected**: What you hear matches what AI said

1. ✅ Place a call and let AI greet you
2. ✅ Say something (e.g., "Hello, can you hear me?")
3. ✅ Let AI respond
4. ✅ Check transcript in the console
5. ✅ Verify transcript matches what you heard

### Test Case 3: Interruption Test
**Expected**: Buffered audio is cleared when you interrupt

1. ✅ Place a call
2. ✅ Wait for AI to start speaking
3. ✅ Interrupt by speaking over the AI
4. ✅ Verify AI stops and listens to you
5. ✅ Verify no stale audio plays after your interruption

## Detailed Test (30 minutes)

### Test Case 4: Slow Connection Simulation
**Expected**: Buffering kicks in and flushes when ready

**Method 1: Network throttling**
1. Add artificial delay in MediaLink connection
2. Place a call
3. Check logs for: `flushing N buffered audio frames`
4. Verify audio plays after the delay

**Method 2: Busy server**
1. Load test the server (many concurrent calls)
2. Place additional test calls
3. Some should show buffering behavior
4. Verify all calls eventually hear AI voice

### Test Case 5: Multiple Call Types

**Incoming Call (Auto-answer)**
- ✅ Enable auto-answer
- ✅ Place a call
- ✅ Verify AI greets immediately
- ✅ Verify conversation works normally

**Callback (AI calling back)**
- ✅ Miss a call
- ✅ Wait for AI to call back
- ✅ Answer the callback
- ✅ Verify AI says it's calling back
- ✅ Verify voice is clear

**Receptionist Mode**
- ✅ Set mode to receptionist
- ✅ Place a call
- ✅ Verify greeting mentions business name
- ✅ Verify booking link can be sent

**Outreach Mode**
- ✅ Set up an outreach campaign
- ✅ Place an outbound call
- ✅ Verify sales pitch is audible
- ✅ Verify outcome is recorded

### Test Case 6: Edge Cases

**Very Quick Gemini Response**
- ✅ Use a simple prompt that generates immediate response
- ✅ Verify audio isn't lost even with fastest Gemini response

**Long Audio (Buffer Limits)**
- ✅ Trigger a long AI response (ask AI to list many things)
- ✅ Verify buffer limits don't cause issues
- ✅ Check memory usage stays reasonable

**Connection Drops and Recovers**
- ✅ Simulate MediaLink disconnection during call
- ✅ Verify MediaLink reconnects
- ✅ Verify audio resumes properly
- ✅ Verify pending frames are handled correctly

## Log Patterns to Watch

### Healthy Pattern (Fast Connection)
```
agent <callId>: Gemini Live setup complete, phoneLive=true, mediaIsLive=true
agent <callId>: Gemini sent audio chunk (XXX bytes), phoneLive=true, mediaIsLive=true
```

### Buffering Pattern (Slow Connection)
```
agent <callId>: Gemini Live setup complete, phoneLive=false, mediaIsLive=false
agent <callId>: Gemini sent audio chunk (XXX bytes), phoneLive=false, mediaIsLive=false
agent <callId>: flushing 15 buffered audio frames
```

### Error Pattern (Connection Failed)
```
agent <callId>: Gemini Live setup complete, phoneLive=false, mediaIsLive=false
agent <callId>: Gemini sent audio chunk (XXX bytes), phoneLive=false, mediaIsLive=false
agent <callId>: media socket closed (...)
agent <callId>: phone audio did not come back in 25 s
```

## Performance Metrics

Track these metrics for 100 test calls:

| Metric | Expected | Actual | Pass/Fail |
|--------|----------|--------|-----------|
| Calls with AI voice heard | 100% | | |
| Calls requiring buffering | <10% | | |
| Average buffer size (when buffering occurs) | <50 frames | | |
| Max buffer size observed | <500 frames | | |
| Memory usage increase | <50MB | | |
| Call setup time | <2s | | |
| Audio delay (perceived) | <500ms | | |

## Acceptance Criteria

✅ **Must Have**:
- [ ] 100% of test calls hear AI voice
- [ ] No audio loss in any scenario
- [ ] Transcripts match what caller hears
- [ ] Interruptions work correctly
- [ ] No memory leaks over 1000 calls

✅ **Performance**:
- [ ] Buffering occurs in <10% of calls (indicates good connection speeds)
- [ ] When buffering occurs, <100 frames buffered on average
- [ ] No perceived audio delay >1s
- [ ] Memory usage stable over extended testing

✅ **Edge Cases**:
- [ ] Works with very fast Gemini responses
- [ ] Works with slow network connections
- [ ] Handles connection drops gracefully
- [ ] Buffer limits prevent memory issues

## Rollback Plan

If issues are detected in production:

1. **Immediate Rollback**:
   ```bash
   git revert <commit-sha>
   git push origin main
   # Redeploy
   ```

2. **Partial Rollback** (if only one agent type has issues):
   - Revert changes to either `gemini-call-agent.ts` OR `pipeline-agent.ts`
   - Keep the working agent type with the fix

3. **Feature Flag** (if available):
   - Add a config flag to enable/disable buffering
   - Gradually roll out by percentage of traffic

## Post-Deployment Monitoring

Monitor for first 24 hours after deployment:

**Key Metrics**:
- Call success rate (AI voice heard)
- Average buffer flush count
- Error rate in audio pipeline
- Memory usage trends
- Customer complaints about audio

**Alert Thresholds**:
- Call success rate drops below 95%
- Average buffer size >200 frames
- Memory usage increases >100MB
- Error rate in audio pipeline >1%

**Review Points**:
- 1 hour after deployment
- 6 hours after deployment
- 24 hours after deployment
- 1 week after deployment

## Success Criteria

The fix is considered successful when:

1. ✅ Zero reports of "AI voice not playing" for 7 days
2. ✅ All test cases pass consistently
3. ✅ Performance metrics within expected ranges
4. ✅ No new errors introduced
5. ✅ Memory usage stable over extended periods

---

**Version**: 1.0  
**Last Updated**: 2024-12-21  
**Author**: Kiro AI Assistant  
**Related PR**: #1
