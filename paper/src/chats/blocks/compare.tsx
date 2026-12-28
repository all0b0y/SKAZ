import type { BlockProps } from './types'

export default function Compare({ block, refs }: BlockProps<'compare'>) {
  return <div className="b54-tw"><table>
    <thead><tr>
      <th />
      {block.columns.map((column, index) => <th scope="col" key={index}>{column}</th>)}
    </tr></thead>
    <tbody>{block.rows.map(row => <tr key={row.id}>
      <th scope="row">{row.label}</th>
      {row.cells.map((cell, index) => <td key={cell?.id ?? index}>
        {cell ? <>{cell.text} {refs(cell)}</> : <span className="mut">Not in your materials</span>}
      </td>)}
    </tr>)}</tbody>
  </table></div>
}
