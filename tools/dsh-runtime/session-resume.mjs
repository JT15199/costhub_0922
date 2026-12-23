export const name = 'costhub-session-resume';
export const inject = ['agents', 'sessionPersistence'];

export function apply(ctx) {
  const create = ctx.agents.create.bind(ctx.agents);
  ctx.agents.create = async options => {
    try {
      const previous = await ctx.sessionPersistence.open(options.sessionId, 'read');
      await previous.close();
    } catch (error) {
      if (error?.name === 'SessionPersistenceNotFoundError') return create(options);
      throw error;
    }
    return ctx.agents.resume({
      resumeSessionId: options.sessionId,
      agentOptions: options.agentOptions,
    });
  };
}
