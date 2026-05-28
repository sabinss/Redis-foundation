// BullMQ needs maxRetriesPerRequest: null — without it, workers crash
// when Redis is briefly unavailable (e.g. during a restart)
const connection = {
    host: 'localhost',
    port: 6379,
    maxRetriesPerRequest: null,
};

export default connection;
