const OWNER_ROLES = ['owner', 'admin'];
const CO_ROLES = ['co', 'staff', 'credit_officer'];


const transitions = {
  loanRequest: {
    forward: { from: ['pending_co_review'], roles: CO_ROLES, to: 'pending_owner_approval' },
    approve: { from: ['pending_owner_approval'], roles: OWNER_ROLES, to: 'owner_approved' },
    reject: {
      from: ['pending_co_review', 'pending_owner_approval'],
      roles: [...OWNER_ROLES, ...CO_ROLES],
      to: 'rejected'
    },
    disburse: { from: ['owner_approved', 'accountant_approved'], roles: CO_ROLES, to: 'disbursed' }
  },
  payment: {
    verify: { from: ['pending_owner_verification'], roles: OWNER_ROLES, to: 'owner_verified' },
    reject: {
      from: ['pending_owner_verification', 'owner_verified'],
      roles: [...OWNER_ROLES, ...CO_ROLES],
      to: 'rejected'
    },
    approve: { from: ['owner_verified'], roles: CO_ROLES, to: 'approved' }
  }
};

function getTransitionError(entity, action, currentStatus, role) {
  const transition = transitions[entity] && transitions[entity][action];
  if (!transition) {
    return { status: 400, code: 'INVALID_WORKFLOW_ACTION', message: 'Unsupported workflow action' };
  }

  const normalizedRole = String(role || '').toLowerCase();
  if (!transition.roles.includes(normalizedRole)) {
    return { status: 403, code: 'FORBIDDEN', message: 'This role cannot perform this workflow action' };
  }
  if (
    entity === 'loanRequest'
    && action === 'reject'
    && (
      (currentStatus === 'pending_co_review' && !CO_ROLES.includes(normalizedRole))
      || (currentStatus === 'pending_owner_approval' && !OWNER_ROLES.includes(normalizedRole))
    )
  ) {
    return { status: 403, code: 'FORBIDDEN', message: 'This role cannot reject the request at this workflow stage' };
  }
  if (
    entity === 'payment'
    && action === 'reject'
    && currentStatus === 'pending_owner_verification'
    && !OWNER_ROLES.includes(normalizedRole)
  ) {
    return {
      status: 403,
      code: 'OWNER_VERIFICATION_REQUIRED',
      message: 'Only the Owner can reject a payment before verifying the transfer'
    };
  }
  if (entity === 'payment' && action === 'approve' && currentStatus === 'pending_owner_verification') {
    return {
      status: 403,
      code: 'OWNER_VERIFICATION_REQUIRED',
      message: 'Owner verification is required before a CO can approve this payment'
    };
  }
  if (!transition.from.includes(currentStatus)) {
    return {
      status: 409,
      code: 'INVALID_WORKFLOW_STATUS',
      message: `Cannot ${action} while status is ${currentStatus || 'unknown'}`
    };
  }
  return null;
}

module.exports = {
  OWNER_ROLES,
  CO_ROLES,
  transitions,
  getTransitionError
};
