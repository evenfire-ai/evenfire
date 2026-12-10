import type { RefObject } from 'react'
import { Empty, Flex, Spin, Typography } from 'antd'
import { AgentWorkspace } from '../components/agents/AgentWorkspace'
import { FleetBoard } from '../components/agents/FleetBoard'
import { useNavigationContext } from '../contexts/NavigationContext'
import { useAgentsDataController } from '../hooks/domain/useAgentsDataController'

type AgentsPageProps = {
  scrollContainerRef: RefObject<HTMLElement | null>
}

export function AgentsPage({ scrollContainerRef }: AgentsPageProps) {
  const { agentNames, loading, error } = useAgentsDataController()
  const { selectedAgent } = useNavigationContext()

  return selectedAgent ? (
    <AgentWorkspace scrollContainerRef={scrollContainerRef} />
  ) : agentNames.length ? (
    <FleetBoard />
  ) : (
    <section className="page">
      <div className="page-header">
        <h2>Agents</h2>
        <p className="muted">Create, manage, and monitor your AI agents from one place.</p>
      </div>
      <section className="page-card">
        {loading ? (
          <Flex align="center" gap="small" role="status">
            <Spin size="small" />
            <Typography.Text type="secondary">Fetching authorized agents...</Typography.Text>
          </Flex>
        ) : error ? (
          <div className="composer-error">
            <p className="error-text">{error}</p>
          </div>
        ) : (
          <Empty
            description={
              <Flex vertical>
                <Typography.Title level={4}>No agents available</Typography.Title>
                <Typography.Text>You do not currently have authorized agents.</Typography.Text>
              </Flex>
            }
          />
        )}
      </section>
    </section>
  )
}
