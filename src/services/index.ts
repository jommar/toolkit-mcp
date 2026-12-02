export { JiraClient, describeError } from './jira/jira-client.js';
export { GitHubClient, ISSUE_KEY_PATTERN, describeGitHubError } from './github/github-client.js';
export { FigmaClient } from './figma/figma-client.js';
export {
  ConfluenceClient,
  describeConfluenceError,
  storageToText,
  markdownToStorage,
} from './confluence/confluence-client.js';
export { JenkinsClient, describeJenkinsError } from './jenkins/jenkins-client.js';
export { SlackClient } from './slack/slack-client.js';
export type { JiraConfig, ConfluenceConfig } from './config.js';
export { loadConfig, loadConfluenceConfig } from './config.js';
export type {
  JiraUser,
  JiraIssue,
  SearchResult,
  JiraTransition,
  JiraComment,
  IssueLinkType,
  JiraChangelogItem,
  JiraChangelogEntry,
  JiraChangelogPage,
  GetChangelogsOptions,
  GetChangelogsResult,
} from './jira/jira-client.js';
export type {
  PrInfo,
  PrSearchResult,
  PrCreated,
  PrComment,
  PrCommit,
  BranchInfo,
  PullRequestDetail,
  PullRequestReview,
  CheckRun,
  PullRequestChecks,
  PrSearchOptions,
  PrReviewComment,
  CreateReviewCommentInput,
  PrReviewSubmitted,
  PrReviewEvent,
  SubmitPrReviewInput,
  ReviewThread,
  MergeResult,
  CopilotUnresolvedPrsOptions,
  CopilotUnresolvedPrsResult,
} from './github/github-client.js';
export type {
  FigmaUser,
  FigmaFileResponse,
  FigmaNodesResponse,
  FigmaImagesResponse,
  FigmaComment,
  FigmaStyle,
  FigmaVariablesResponse,
  FigmaVersion,
} from './figma/figma-client.js';
export type {
  ConfluenceUser,
  ConfluenceSpace,
  ConfluenceSearchResult,
  ConfluencePage,
  Paged,
} from './confluence/confluence-client.js';
export type { JenkinsJob, JenkinsBuild, JenkinsBuildDetail, JenkinsConsolePage } from './jenkins/jenkins-client.js';
export { DEV_FIELDS, toSlimIssue, toSlimComment, toSlimAttachment, toSlimChangelog, adfToText } from './slim.js';
export type {
  SlimIssue,
  SlimComment,
  SlimAttachment,
  SlimChangelogItem,
  SlimChangelogEntry,
  SlimChangelogOptions,
} from './slim.js';
