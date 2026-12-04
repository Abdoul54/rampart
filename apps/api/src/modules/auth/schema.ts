// Request/response contracts live in @rampart/shared so the web app validates
// with the same schemas. Re-exported here to keep the module layout uniform.
export {
  type Me,
  type PublicUser,
  type SetupInput,
  type SetupStatus,
  setupSchema,
} from "@rampart/shared";
