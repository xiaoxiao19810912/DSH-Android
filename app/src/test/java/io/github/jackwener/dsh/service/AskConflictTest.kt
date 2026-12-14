package io.github.jackwener.dsh.service

import io.github.jackwener.dsh.core.session.RowStatus
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * "Ask about this screen" must not create a competing conversation while one is running/waiting:
 * that was the 2026-12-15 42c+7f15 starting point.
 */
class AskConflictTest {
    @Test fun `no active conversation allows Ask`() {
        assertNull(AgentStatus.activeAskConflict(mapOf("a" to RowStatus.Idle)))
        assertNull(AgentStatus.activeAskConflict(emptyMap()))
    }

    @Test fun `a running conversation blocks Ask`() {
        assertEquals("42c", AgentStatus.activeAskConflict(mapOf("42c" to RowStatus.Running, "old" to RowStatus.Idle)))
    }

    @Test fun `a waiting conversation is preferred so the user can answer it first`() {
        val status = mapOf("run" to RowStatus.Running, "wait" to RowStatus.Approval, "q" to RowStatus.Question)
        assertEquals("wait", AgentStatus.activeAskConflict(status))
        val onlyQuestion = mapOf("run" to RowStatus.Running, "q" to RowStatus.Question)
        assertEquals("q", AgentStatus.activeAskConflict(onlyQuestion))
    }

    @Test fun `a subagent's activity counts for its root conversation`() {
        val status = mapOf("root/child" to RowStatus.Running, "other" to RowStatus.Idle)
        assertEquals("root", AgentStatus.activeAskConflict(status))
    }

    @Test fun `approval outranks a running sibling`() {
        val status = mapOf("run" to RowStatus.Running, "wait" to RowStatus.Approval)
        assertEquals("wait", AgentStatus.activeAskConflict(status))
    }
}
