// Shared access rules for document downloads, public team photos and client tickets.
const { hasPermission } = require('./roles');
const { PUBLIC_TEAM_WHERE } = require('./teamProfile');

// A client may open a ticket, and staff need manage_support.
function canCreateTicket(role) {
  return role === 'CLIENT' || hasPermission(role, 'manage_support');
}

// A client may download a document only from their own project. Staff need
// manage_client_communication or manage_clients.
function canDownloadDocument(user, document, clientProject) {
  if (!user || !document) return false;
  if (hasPermission(user.role, 'manage_client_communication') || hasPermission(user.role, 'manage_clients')) {
    return true;
  }
  if (user.role !== 'CLIENT') return false;
  return Boolean(clientProject && clientProject.id === document.projectId);
}

function publicTeamPhotoWhere(id) {
  return { ...PUBLIC_TEAM_WHERE, id };
}

function findPublicTeamPhoto(prisma, id) {
  return prisma.user.findFirst({
    where: publicTeamPhotoWhere(id),
    select: { photoData: true }
  });
}

const ticketInclude = {
  client: { select: { fullName: true, email: true } },
  project: { select: { title: true } },
  messages: {
    orderBy: { createdAt: 'asc' },
    include: { sender: { select: { fullName: true, role: true } } }
  }
};

// Clients see only PUBLIC messages. Staff keep the full thread.
const clientTicketInclude = {
  ...ticketInclude,
  messages: {
    ...ticketInclude.messages,
    where: { type: 'PUBLIC' }
  }
};

module.exports = {
  canCreateTicket,
  canDownloadDocument,
  publicTeamPhotoWhere,
  findPublicTeamPhoto,
  ticketInclude,
  clientTicketInclude
};
