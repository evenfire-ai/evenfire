import { flushSync } from 'react-dom'
import { Dropdown } from 'antd'
import { createRoot } from 'react-dom/client'
import { AgentTitleSelector } from '../../../ui/src/components/agents/AgentTitleSelector'

const root = createRoot(document.getElementById('selector-fixture')!)

function renderSelector(empty: boolean) {
  flushSync(() => {
    root.render(
      <>
        <Dropdown
          open
          autoFocus={false}
          menu={{ items: [{ key: 'other', label: <button>Other popup target</button> }] }}
        >
          <button>Other popup trigger</button>
        </Dropdown>
        <AgentTitleSelector
          ariaLabel="Switch chat agent"
          emptyLabel="No agents"
          options={empty ? [] : [{ id: 'alpha', label: 'Alpha' }]}
          selectedId="alpha"
          selectedLabel="Alpha"
          onSelectAgent={() => undefined}
          onOpenRoute={() => undefined}
        />
      </>
    )
  })
}

Object.assign(window, {
  agentTitleSelectorFocus: { render: renderSelector },
})
