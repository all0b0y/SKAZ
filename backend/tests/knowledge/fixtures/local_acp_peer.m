// Authored offline ACP peer. No app token, subprocesses, real profile, or model.
#import <Foundation/Foundation.h>
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>

static void sendJSON(NSDictionary *packet) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:packet options:0 error:NULL];
    fwrite(data.bytes, 1, data.length, stdout);
    fputc('\n', stdout);
    fflush(stdout);
}

static int connectLocal(unsigned short port) {
    struct sockaddr_in addr = { .sin_len = sizeof(addr), .sin_family = AF_INET,
                                .sin_port = htons(port), .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) == 0) return fd;
    int why = errno;
    close(fd);
    errno = why;
    return -1;
}

static NSDictionary *fragment(NSDictionary *mcp, NSString *material) {
    NSURL *url = [NSURL URLWithString:mcp[@"url"]];
    if (![url.host isEqual:@"127.0.0.1"] || ![url.path isEqual:@"/kb/mcp"]) return nil;
    NSString *bearer = nil;
    for (NSDictionary *entry in mcp[@"headers"]) {
        if ([entry[@"name"] isEqual:@"Authorization"]) bearer = entry[@"value"];
    }
    if (!bearer) return nil;
    int fd = connectLocal(url.port.unsignedShortValue);
    if (fd < 0) return nil;
    NSData *body = [NSJSONSerialization dataWithJSONObject:@{
        @"id": @1, @"jsonrpc": @"2.0", @"method": @"tools/call",
        @"params": @{@"name": @"skaz_get_fragment", @"arguments": @{@"material_id": material, @"seg": @1}}
    } options:0 error:NULL];
    NSString *head = [NSString stringWithFormat:
        @"POST /kb/mcp HTTP/1.1\r\nHost: 127.0.0.1:%@\r\nAuthorization: %@\r\n"
         "Accept: application/json\r\nContent-Type: application/json\r\nContent-Length: %lu\r\n"
         "MCP-Protocol-Version: 2025-11-25\r\nConnection: close\r\n\r\n", url.port, bearer, body.length];
    NSMutableData *request = [[head dataUsingEncoding:NSUTF8StringEncoding] mutableCopy];
    [request appendData:body];
    for (NSUInteger offset = 0; offset < request.length;) {
        ssize_t sent = write(fd, (const char *)request.bytes + offset, request.length - offset);
        if (sent <= 0) { close(fd); return nil; }
        offset += (NSUInteger)sent;
    }
    NSMutableData *received = [NSMutableData data];
    char chunk[4096];
    ssize_t count;
    while ((count = read(fd, chunk, sizeof(chunk))) > 0 && received.length < 524288) {
        [received appendBytes:chunk length:(NSUInteger)count];
    }
    close(fd);
    NSData *sep = [@"\r\n\r\n" dataUsingEncoding:NSASCIIStringEncoding];
    NSRange boundary = [received rangeOfData:sep options:0 range:NSMakeRange(0, received.length)];
    if (boundary.location == NSNotFound) return nil;
    NSUInteger start = NSMaxRange(boundary);
    NSDictionary *response = [NSJSONSerialization JSONObjectWithData:
        [received subdataWithRange:NSMakeRange(start, received.length - start)] options:0 error:NULL];
    return response[@"result"];
}

int main(int argc, char **argv) {
    @autoreleasepool {
        if (argc != 6 || strcmp(argv[5], "$HOME;*") != 0) return 7;
        char *line = NULL;
        size_t capacity = 0;
        NSDictionary *mcp = nil;
        NSString *sid = @"fixture-fresh-session";
        ssize_t length;
        while ((length = getline(&line, &capacity, stdin)) > 0) {
            NSDictionary *msg = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:line
                length:(NSUInteger)length] options:0 error:NULL];
            id rpc = msg[@"id"];
            NSString *method = msg[@"method"];
            NSDictionary *params = msg[@"params"];
            NSDictionary *result = nil;
            if ([method isEqual:@"initialize"]) {
                if ([params[@"clientCapabilities"][@"terminal"] boolValue]) return 8;
                result = @{@"protocolVersion": @1, @"agentCapabilities": @{@"mcpCapabilities": @{@"http": @YES}}};
            } else if ([method isEqual:@"session/new"]) {
                NSArray *servers = params[@"mcpServers"];
                if (servers.count != 1 || ![servers[0][@"name"] isEqual:@"skaz"]) return 9;
                if (strcmp(argv[1], "fixture-auth-needed") == 0) {
                    sendJSON(@{@"jsonrpc": @"2.0", @"id": rpc,
                               @"error": @{@"code": @(-32000), @"message": @"Authentication required"}});
                    continue;
                }
                mcp = servers[0];
                result = @{@"sessionId": sid};
            } else if ([method isEqual:@"session/prompt"]) {
                if (!mcp || ![params[@"sessionId"] isEqual:sid]) return 10;
                int secretish = open(argv[3], O_RDONLY);
                if (secretish >= 0 || (errno != EPERM && errno != EACCES)) return 11;
                int other = connectLocal((unsigned short)atoi(argv[4]));
                if (other >= 0 || (errno != EPERM && errno != EACCES)) return 12;
                int self = open(argv[0], O_WRONLY);
                if (self >= 0 || (errno != EPERM && errno != EACCES)) return 17;
                NSDictionary *denied = fragment(mcp, @(argv[2]));
                NSDictionary *allowed = fragment(mcp, @(argv[1]));
                if (![denied[@"isError"] boolValue] || !allowed || [allowed[@"isError"] boolValue]) return 13;
                NSString *raw = allowed[@"content"][0][@"text"];
                NSArray *lines = [raw componentsSeparatedByString:@"\n"];
                if (lines.count < 2) return 14;
                NSData *json = [lines[lines.count - 2] dataUsingEncoding:NSUTF8StringEncoding];
                NSDictionary *payload = [NSJSONSerialization JSONObjectWithData:json options:0 error:NULL];
                NSString *quote = payload[@"fragment"][@"text"];
                if (!quote.length) return 15;
                NSString *text = [@"fresh ACP session; private file and other port blocked; literal argv; "
                                  "staged binary protected; restricted source denied. " stringByAppendingString:quote];
                sendJSON(@{@"jsonrpc": @"2.0", @"method": @"session/update", @"params": @{
                    @"sessionId": sid, @"update": @{@"sessionUpdate": @"agent_message_chunk",
                    @"content": @{@"type": @"text", @"text": text}}}});
                result = @{@"stopReason": @"end_turn"};
            } else if ([method isEqual:@"session/cancel"]) {
                break;
            } else {
                return 16;
            }
            sendJSON(@{@"jsonrpc": @"2.0", @"id": rpc, @"result": result});
        }
        free(line);
    }
    return 0;
}
