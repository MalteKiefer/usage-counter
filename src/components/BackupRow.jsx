import Icon from './Icon.jsx';

// A disclosure keeps its native keyboard behavior. A link to another panel is a button.
export default function BackupRow({ icon, title, description, children, onClick, ...props }) {
  const Row = onClick ? 'button' : 'summary';
  return (
    <Row className="backup-row" type={onClick ? 'button' : undefined} onClick={onClick} {...props}>
      <span className="settings-tile"><Icon name={icon} /></span>
      <span className="backup-label">
        <span>{title}</span>
        <small>{description}</small>
      </span>
      {children}
      <Icon name="ChevronRight" size={15} />
    </Row>
  );
}
