export type SessionStatus = "collecting" | "training" | "ready";

export interface ContributorInfo {
  clientId: string;
  participantId: string;
  displayName: string;
  classIndex: number;
  joinedAt: number;
}

export interface StoredModelArtifacts {
  modelTopology: unknown;
  weightSpecs: unknown[];
  weightData: Buffer;
  metadata: Record<string, unknown>;
}

interface Session {
  sessionId: string;
  trainerClientId: string;
  trainerDisplayName: string;
  classLabels: string[];
  sampleCounts: number[];
  status: SessionStatus;
  contributorsByClientId: Map<string, ContributorInfo>;
  assignmentByParticipantId: Map<string, number>;
  nextAssignmentIndex: number;
  modelArtifacts: StoredModelArtifacts | null;
  modelVersion: number;
}

export interface SessionSnapshot {
  sessionId: string;
  trainerConnected: boolean;
  trainerDisplayName: string;
  classLabels: string[];
  sampleCounts: number[];
  status: SessionStatus;
  totalSamples: number;
  modelVersion: number;
  contributors: ContributorInfo[];
}

export class SessionStore {
  private readonly sessions = new Map<string, Session>();

  public createOrAttachTrainer(
    sessionId: string,
    trainerClientId: string,
    trainerDisplayName: string,
    classLabels: string[],
  ) {
    const labels = classLabels.filter((label) => label.trim().length > 0);
    if (labels.length < 2) {
      return {
        ok: false as const,
        reason: "At least two class labels are required",
      };
    }

    let session = this.sessions.get(sessionId);
    if (!session) {
      session = {
        sessionId,
        trainerClientId,
        trainerDisplayName,
        classLabels: labels,
        sampleCounts: labels.map(() => 0),
        status: "collecting",
        contributorsByClientId: new Map(),
        assignmentByParticipantId: new Map(),
        nextAssignmentIndex: 0,
        modelArtifacts: null,
        modelVersion: 0,
      };
      this.sessions.set(sessionId, session);
      return { ok: true as const, session, created: true };
    }

    if (
      session.trainerClientId &&
      session.trainerClientId !== trainerClientId
    ) {
      return {
        ok: false as const,
        reason: "Session already has an active trainer",
      };
    }

    if (
      session.classLabels.length !== labels.length ||
      session.classLabels.some((label, index) => label !== labels[index])
    ) {
      return {
        ok: false as const,
        reason: "Class labels must match existing session labels",
      };
    }

    session.trainerClientId = trainerClientId;
    session.trainerDisplayName = trainerDisplayName;
    return { ok: true as const, session, created: false };
  }

  public joinContributor(
    sessionId: string,
    contributorClientId: string,
    participantId: string,
    displayName: string,
  ) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { ok: false as const, reason: "Session does not exist" };
    }
    if (!session.trainerClientId && session.status !== "ready") {
      return { ok: false as const, reason: "Trainer is not connected" };
    }

    const existingClass = session.assignmentByParticipantId.get(participantId);
    const classIndex =
      existingClass === undefined
        ? this.assignNextClassIndex(session)
        : existingClass;

    if (existingClass === undefined) {
      session.assignmentByParticipantId.set(participantId, classIndex);
    }

    const contributor: ContributorInfo = {
      clientId: contributorClientId,
      participantId,
      displayName,
      classIndex,
      joinedAt: Date.now(),
    };
    session.contributorsByClientId.set(contributorClientId, contributor);

    return {
      ok: true as const,
      contributor,
      classLabel: session.classLabels[classIndex],
      session,
    };
  }

  public removeContributor(sessionId: string, contributorClientId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }

    const contributor = session.contributorsByClientId.get(contributorClientId);
    if (!contributor) {
      return null;
    }

    session.contributorsByClientId.delete(contributorClientId);
    return contributor;
  }

  public detachTrainer(sessionId: string, trainerClientId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }
    if (session.trainerClientId !== trainerClientId) {
      return null;
    }

    session.trainerClientId = "";
    return session;
  }

  public shouldKeepSessionAlive(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return false;
    }
    return session.status === "ready" && !!session.modelArtifacts;
  }

  public deleteSession(sessionId: string) {
    this.sessions.delete(sessionId);
  }

  public isTrainer(sessionId: string, clientId: string) {
    const session = this.sessions.get(sessionId);
    return !!session && session.trainerClientId === clientId;
  }

  public getSession(sessionId: string) {
    return this.sessions.get(sessionId) ?? null;
  }

  public setStatus(sessionId: string, status: SessionStatus) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }
    session.status = status;
    return session;
  }

  public recordAcceptedSample(sessionId: string, classIndex: number) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }
    if (classIndex < 0 || classIndex >= session.sampleCounts.length) {
      return null;
    }

    session.sampleCounts[classIndex] += 1;
    return {
      classSampleCount: session.sampleCounts[classIndex],
      totalSamples: session.sampleCounts.reduce((acc, count) => acc + count, 0),
    };
  }

  public saveModelArtifacts(
    sessionId: string,
    artifacts: StoredModelArtifacts,
  ) {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }

    session.modelArtifacts = artifacts;
    session.modelVersion += 1;
    session.status = "ready";
    return {
      version: session.modelVersion,
      session,
    };
  }

  public getModelArtifacts(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session || !session.modelArtifacts) {
      return null;
    }
    return {
      modelArtifacts: session.modelArtifacts,
      version: session.modelVersion,
      classLabels: session.classLabels,
    };
  }

  public getSnapshot(sessionId: string): SessionSnapshot | null {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }

    return {
      sessionId,
      trainerConnected: !!session.trainerClientId,
      trainerDisplayName: session.trainerDisplayName,
      classLabels: session.classLabels,
      sampleCounts: session.sampleCounts,
      status: session.status,
      totalSamples: session.sampleCounts.reduce((acc, count) => acc + count, 0),
      modelVersion: session.modelVersion,
      contributors: Array.from(session.contributorsByClientId.values()),
    };
  }

  private assignNextClassIndex(session: Session) {
    const classIndex = session.nextAssignmentIndex % session.classLabels.length;
    session.nextAssignmentIndex += 1;
    return classIndex;
  }
}
